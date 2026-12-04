// The admin routes (ticket 3.2): `GET /api/admin/settings` and `PUT /api/admin/settings` read and change the
// workshop's caps; ticket 3.5: `POST /api/admin/stop` and `POST /api/admin/resume` turn the global Stop on and off (the
// AI worker, the launcher and its minute check read it; see docs/decisions.md "(3.5)"). Only the admin may use them: the role comes from the allow-list through the one session check
// (ticket 3.1), never from the profile, and anyone else gets the same 404 as an unknown route.
import {
  isJsonContentType,
  jsonResponse,
  readJsonObject,
  unsupportedMediaTypeResponse,
  type HttpRequest,
  type HttpResponse,
} from "../http.js";
import { FAILED_MESSAGE, notFoundResponse } from "../participant/participant.js";
import { requireSession, type SessionReader } from "../session/session.js";
import { errorName } from "../sign-in/code-request.js";
import { CAP_RANGES, MAX_EMAIL_DOMAINS, NO_CHANGE_LIMIT, parseCaps, parseEmailDomains, type WorkshopSettings } from "../workshop/settings.js";
import type { SettingsStore } from "../workshop/store.js";

export const SETTINGS_GET_ROUTE = "GET /api/admin/settings";
export const SETTINGS_PUT_ROUTE = "PUT /api/admin/settings";
export const STOP_ROUTE = "POST /api/admin/stop";
export const RESUME_ROUTE = "POST /api/admin/resume";
/** Ticket 3.21: the switch "Apps may use AI" (`{"enabled": true|false}`). */
export const APP_AI_ROUTE = "PUT /api/admin/app-ai";
/** Ticket 3.32 try 2: the switch "Apps may run server code" (`{"enabled": true|false}`), off by default. */
export const APP_SERVERS_ROUTE = "PUT /api/admin/app-servers";
/** Ticket 3.34: the company's email domains apps may email (`{"domains": ["example.com"]}`), none by default. */
export const APP_EMAIL_DOMAINS_ROUTE = "PUT /api/admin/app-email-domains";
export const ADMIN_ROUTES = [SETTINGS_GET_ROUTE, SETTINGS_PUT_ROUTE, STOP_ROUTE, RESUME_ROUTE, APP_AI_ROUTE, APP_SERVERS_ROUTE, APP_EMAIL_DOMAINS_ROUTE] as const;

/** Ticket 3.21: the 400 answer of the switch route. */
export const BAD_APP_AI_MESSAGE = "Send enabled: true or false, as JSON.";
/** Ticket 3.34: the 400 answer of the email domains route. */
export const BAD_EMAIL_DOMAINS_MESSAGE = `Send domains: a list of at most ${MAX_EMAIL_DOMAINS} email domains (such as "example.com"), as JSON.`;
/** Ticket 3.34 try 2: the 400 answer when a domain is a public webmail one (workshop/settings.ts PUBLIC_WEBMAIL_DOMAINS). */
export const PUBLIC_WEBMAIL_MESSAGE =
  "Public webmail domains (such as gmail.com, outlook.com or gmx.de) cannot be company email domains: anyone can have an address there. Give only the company's own domains.";

/** The 400 answer, naming the allowed ranges (never echoing what was sent). */
export const BAD_SETTINGS_MESSAGE =
  `Send aiBudgetUsd (${CAP_RANGES.aiBudgetUsd.min} to ${CAP_RANGES.aiBudgetUsd.max} dollars), ` +
  `changeRequestsPerPerson (${CAP_RANGES.changeRequestsPerPerson.min} to ${CAP_RANGES.changeRequestsPerPerson.max}, ${NO_CHANGE_LIMIT} for no limit), ` +
  `buildsAtOnce (${CAP_RANGES.buildsAtOnce.min} to ${CAP_RANGES.buildsAtOnce.max}), ` +
  `appDailyCapUsd (${CAP_RANGES.appDailyCapUsd.min} to ${CAP_RANGES.appDailyCapUsd.max} dollars) and ` +
  `allAppsDailyCapUsd (${CAP_RANGES.allAppsDailyCapUsd.min} to ${CAP_RANGES.allAppsDailyCapUsd.max} dollars), as numbers.`;

export type AdminRoute = "settings-get" | "settings-put" | "stop" | "resume" | "app-ai" | "app-servers" | "app-email-domains" | "unknown";
export type AdminOutcome = "ok" | "saved" | "stopped" | "resumed" | "app-ai-on" | "app-ai-off" | "app-servers-on" | "app-servers-off" | "app-email-domains-saved" | "unauthorized" | "removed" | "not-found" | "invalid-request" | "unsupported-media-type" | "failed";

/** The only things ever logged: route and outcome (no id, no values, no body). */
export interface AdminLogEntry {
  event: "admin";
  route: AdminRoute;
  outcome: AdminOutcome;
  error?: string;
}

export interface AdminDeps {
  sessions: SessionReader;
  settings: SettingsStore;
  now: () => Date;
  log: (entry: AdminLogEntry) => void;
}

/** The settings as the API returns them. */
export function settingsBody(settings: WorkshopSettings, appEmailDomains: string[] = []): Record<string, unknown> {
  return {
    aiBudgetUsd: settings.aiBudgetUsd,
    changeRequestsPerPerson: settings.changeRequestsPerPerson,
    buildsAtOnce: settings.buildsAtOnce,
    appDailyCapUsd: settings.appDailyCapUsd,
    allAppsDailyCapUsd: settings.allAppsDailyCapUsd,
    stopped: settings.stopped,
    appAiEnabled: settings.appAiEnabled,
    appServersEnabled: settings.appServersEnabled,
    // Ticket 3.34: the company's email domains apps may email.
    appEmailDomains,
  };
}

/** Every admin answer: the settings now, with the email domains (ticket 3.34). */
async function currentBody(deps: AdminDeps): Promise<Record<string, unknown>> {
  const [settings, domains] = await Promise.all([deps.settings.getSettings(), deps.settings.getAppEmailDomains()]);
  return settingsBody(settings, domains);
}

function routeOf(request: HttpRequest): AdminRoute {
  if (request.routeKey === SETTINGS_GET_ROUTE) return "settings-get";
  if (request.routeKey === SETTINGS_PUT_ROUTE) return "settings-put";
  if (request.routeKey === STOP_ROUTE) return "stop";
  if (request.routeKey === RESUME_ROUTE) return "resume";
  if (request.routeKey === APP_AI_ROUTE) return "app-ai";
  if (request.routeKey === APP_SERVERS_ROUTE) return "app-servers";
  if (request.routeKey === APP_EMAIL_DOMAINS_ROUTE) return "app-email-domains";
  return "unknown";
}

async function route(request: HttpRequest, deps: AdminDeps, which: AdminRoute): Promise<{ outcome: AdminOutcome; response: HttpResponse }> {
  const session = await requireSession(request, { sessions: deps.sessions, now: deps.now });
  if (!session.ok) return { outcome: session.reason === "removed" ? "removed" : "unauthorized", response: session.response };
  // Participants and facilitators see the same 404 as for an unknown route; nothing is read or written.
  if (session.role !== "admin" || which === "unknown") return { outcome: "not-found", response: notFoundResponse() };
  if (which === "settings-get") return { outcome: "ok", response: jsonResponse(200, await currentBody(deps)) };
  // Writes need a JSON body, like every other write of the API (a plain form post cannot send one).
  if (!isJsonContentType(request)) return { outcome: "unsupported-media-type", response: unsupportedMediaTypeResponse() };
  if (which === "stop" || which === "resume") {
    // The body is not read: pressing Stop (or Resume) twice is harmless.
    await deps.settings.setStopped(which === "stop", deps.now().toISOString());
    return { outcome: which === "stop" ? "stopped" : "resumed", response: jsonResponse(200, await currentBody(deps)) };
  }
  if (which === "app-email-domains") {
    const parsed = parseEmailDomains(readJsonObject(request)?.["domains"]);
    if (!parsed.ok) return { outcome: "invalid-request", response: jsonResponse(400, { message: parsed.reason === "webmail" ? PUBLIC_WEBMAIL_MESSAGE : BAD_EMAIL_DOMAINS_MESSAGE }) };
    await deps.settings.setAppEmailDomains(parsed.domains, deps.now().toISOString());
    return { outcome: "app-email-domains-saved", response: jsonResponse(200, await currentBody(deps)) };
  }
  if (which === "app-ai" || which === "app-servers") {
    const enabled = readJsonObject(request)?.["enabled"];
    if (typeof enabled !== "boolean") return { outcome: "invalid-request", response: jsonResponse(400, { message: BAD_APP_AI_MESSAGE }) };
    if (which === "app-ai") await deps.settings.setAppAi(enabled, deps.now().toISOString());
    else await deps.settings.setAppServers(enabled, deps.now().toISOString());
    const outcome: AdminOutcome = which === "app-ai" ? (enabled ? "app-ai-on" : "app-ai-off") : enabled ? "app-servers-on" : "app-servers-off";
    return { outcome, response: jsonResponse(200, await currentBody(deps)) };
  }
  const body = readJsonObject(request);
  const parsed = body === undefined ? undefined : parseCaps(body);
  if (parsed === undefined || !parsed.ok) {
    return { outcome: "invalid-request", response: jsonResponse(400, { message: BAD_SETTINGS_MESSAGE, ...(parsed === undefined ? {} : { invalid: parsed.invalid }) }) };
  }
  await deps.settings.putCaps(parsed.caps, deps.now().toISOString());
  return { outcome: "saved", response: jsonResponse(200, await currentBody(deps)) };
}

/** Routes one request; table failures give a 500 with a generic message (logged by error name only). */
export async function handleAdminRequest(request: HttpRequest, deps: AdminDeps): Promise<HttpResponse> {
  const which = routeOf(request);
  try {
    const { outcome, response } = await route(request, deps, which);
    deps.log({ event: "admin", route: which, outcome });
    return response;
  } catch (error) {
    deps.log({ event: "admin", route: which, outcome: "failed", error: errorName(error) });
    return jsonResponse(500, { message: FAILED_MESSAGE });
  }
}
