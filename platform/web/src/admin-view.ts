// The admin section of the facilitator dashboard (ticket 3.12): what each answer of the admin routes (tickets 3.2 and
// 3.5) means for the page, as pure functions so every rule is unit tested without a browser. The DOM wiring is in
// ./facilitator.ts. The page never decides who is the admin: it shows the section only when the list says the viewer
// is the admin AND `GET /api/admin/settings` answers 200 (the API answers 404 to everyone else).
import { ADMIN_TEXTS } from "../../api/workshop/texts.js";
import { messageOf, type ApiAnswer } from "./flow.js";

export const SETTINGS_PATH = "/api/admin/settings";
export const STOP_PATH = "/api/admin/stop";
export const RESUME_PATH = "/api/admin/resume";
/** Ticket 3.21: the switch "Apps may use AI" (`PUT {"enabled": true|false}`). */
export const APP_AI_PATH = "/api/admin/app-ai";
/** Ticket 3.32 try 2: the switch "Apps may run server code" (`PUT {"enabled": true|false}`), off by default. */
export const APP_SERVERS_PATH = "/api/admin/app-servers";
/** Ticket 3.34: the company's email domains apps may email (`PUT {"domains": [...]}`), none by default. */
export const APP_EMAIL_DOMAINS_PATH = "/api/admin/app-email-domains";

/** The caps, in the order the page shows them (the API's field names); the last two since ticket 3.33. */
export const CAP_FIELDS = ["aiBudgetUsd", "changeRequestsPerPerson", "buildsAtOnce", "appDailyCapUsd", "allAppsDailyCapUsd"] as const;
export type CapField = (typeof CAP_FIELDS)[number];
/** The caps in dollars, shown with two decimals. */
const DOLLAR_FIELDS: readonly CapField[] = ["aiBudgetUsd", "appDailyCapUsd", "allAppsDailyCapUsd"];

export interface AdminSettings {
  aiBudgetUsd: number;
  changeRequestsPerPerson: number;
  buildsAtOnce: number;
  /** Ticket 3.33: an app's running cost per UTC day ($1 by default). */
  appDailyCapUsd: number;
  /** Ticket 3.33: all apps' running cost together per UTC day ($15 by default). */
  allAppsDailyCapUsd: number;
  stopped: boolean;
  /** Ticket 3.21: "Apps may use AI" (off unless the API says it is on). */
  appAiEnabled: boolean;
  /** Ticket 3.32 try 2: "Apps may run server code" (off unless the API says it is on). */
  appServersEnabled: boolean;
  /** Ticket 3.34: the company's email domains (absent from an older API: none). */
  appEmailDomains?: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** The settings as the admin routes answer them, or undefined when the body does not have that shape. */
export function parseSettings(body: unknown): AdminSettings | undefined {
  if (!isRecord(body)) return undefined;
  const { aiBudgetUsd, changeRequestsPerPerson, buildsAtOnce, stopped } = body;
  if (!isNumber(aiBudgetUsd) || !isNumber(changeRequestsPerPerson) || !isNumber(buildsAtOnce) || typeof stopped !== "boolean") return undefined;
  // Ticket 3.33: an older API without the running-cost caps reads as their defaults.
  const appDailyCapUsd = isNumber(body["appDailyCapUsd"]) ? body["appDailyCapUsd"] : 1;
  const allAppsDailyCapUsd = isNumber(body["allAppsDailyCapUsd"]) ? body["allAppsDailyCapUsd"] : 15;
  return { aiBudgetUsd, changeRequestsPerPerson, buildsAtOnce, appDailyCapUsd, allAppsDailyCapUsd, stopped, appAiEnabled: body["appAiEnabled"] === true, appServersEnabled: body["appServersEnabled"] === true, ...(Array.isArray(body["appEmailDomains"]) ? { appEmailDomains: domainsOf(body["appEmailDomains"]) } : {}) };
}

/** Ticket 3.34: the domains as the API lists them (anything else reads as none). */
const domainsOf = (value: unknown): string[] => (Array.isArray(value) ? value.filter((d): d is string => typeof d === "string") : []);

/** Ticket 3.34: the domains field's text ("company.example, mail.company.example"). */
export const domainsText = (domains: readonly string[]): string => domains.join(", ");

/** Ticket 3.34: the PUT body from the field as typed (commas or spaces between domains); the API checks each one. */
export const domainsBody = (text: string): { domains: string[] } => ({ domains: text.split(/[\s,;]+/).filter((d) => d !== "") });

/** Ticket 3.34: the line under the domains field. */
export const domainsState = (domains: readonly string[]): string => (domains.length === 0 ? ADMIN_TEXTS.domainsNone : `Apps may email people on the allow-list and at ${domainsText(domains)}.`);

/** Ticket 3.34: `PUT /api/admin/app-email-domains`. */
export function domainsResult(answer: ApiAnswer): { kind: "saved"; settings: AdminSettings; message: string } | { kind: "invalid" | "error"; message: string } | { kind: "signed-out" } | { kind: "not-admin" } {
  if (answer.status === 401) return { kind: "signed-out" };
  if (answer.status === 404) return { kind: "not-admin" };
  if (answer.status === 0) return { kind: "error", message: ADMIN_TEXTS.offline };
  if (answer.status === 400) return { kind: "invalid", message: messageOf(answer.body) ?? ADMIN_TEXTS.domainsSaveFailed };
  const settings = answer.status === 200 ? parseSettings(answer.body) : undefined;
  return settings ? { kind: "saved", settings, message: ADMIN_TEXTS.domainsSaved } : { kind: "error", message: ADMIN_TEXTS.domainsSaveFailed };
}

/** How a field shows a cap: dollars with two decimals ("5.00"), the counts as whole numbers. */
export const fieldValue = (name: CapField, settings: AdminSettings): string =>
  DOLLAR_FIELDS.includes(name) ? settings[name].toFixed(2) : String(settings[name]);

/**
 * The PUT body from the fields as typed: a number where the text is one, else null, so the API (the one place that
 * knows the rules) answers 400 and names the field. The page does not check ranges itself.
 */
export function capsBody(values: Readonly<Record<CapField, string>>): Record<CapField, number | null> {
  const read = (text: string): number | null => {
    const trimmed = text.trim();
    if (trimmed === "") return null;
    const value = Number(trimmed);
    return Number.isFinite(value) ? value : null;
  };
  return {
    aiBudgetUsd: read(values.aiBudgetUsd),
    changeRequestsPerPerson: read(values.changeRequestsPerPerson),
    buildsAtOnce: read(values.buildsAtOnce),
    appDailyCapUsd: read(values.appDailyCapUsd),
    allAppsDailyCapUsd: read(values.allAppsDailyCapUsd),
  };
}

export type SettingsResult =
  | { kind: "settings"; settings: AdminSettings }
  | { kind: "signed-out" }
  /** The API's plain 404: not the admin (whatever the list said). The section stays hidden. */
  | { kind: "not-admin" }
  | { kind: "error"; message: string };

/** `GET /api/admin/settings`. */
export function settingsResult(answer: ApiAnswer): SettingsResult {
  if (answer.status === 401) return { kind: "signed-out" };
  if (answer.status === 404) return { kind: "not-admin" };
  if (answer.status === 0) return { kind: "error", message: ADMIN_TEXTS.offline };
  const settings = answer.status === 200 ? parseSettings(answer.body) : undefined;
  return settings ? { kind: "settings", settings } : { kind: "error", message: ADMIN_TEXTS.readFailed };
}

export type SaveResult =
  | { kind: "saved"; settings: AdminSettings; message: string }
  /** 400: the API's sentence, and the fields it named (each gets its own line beside it). */
  | { kind: "invalid"; message: string; invalid: CapField[] }
  | { kind: "signed-out" }
  | { kind: "not-admin" }
  | { kind: "error"; message: string };

/** `PUT /api/admin/settings`. */
export function saveResult(answer: ApiAnswer): SaveResult {
  if (answer.status === 401) return { kind: "signed-out" };
  if (answer.status === 404) return { kind: "not-admin" };
  if (answer.status === 0) return { kind: "error", message: ADMIN_TEXTS.offline };
  if (answer.status === 400) {
    const named = isRecord(answer.body) && Array.isArray(answer.body["invalid"]) ? answer.body["invalid"] : [];
    const invalid = CAP_FIELDS.filter((name) => named.includes(name));
    return { kind: "invalid", message: messageOf(answer.body) ?? ADMIN_TEXTS.invalid, invalid };
  }
  const settings = answer.status === 200 ? parseSettings(answer.body) : undefined;
  return settings ? { kind: "saved", settings, message: ADMIN_TEXTS.saved } : { kind: "error", message: ADMIN_TEXTS.saveFailed };
}

export type SwitchResult =
  | { kind: "switched"; settings: AdminSettings }
  | { kind: "signed-out" }
  | { kind: "not-admin" }
  /**
   * Anything else (a 500, no answer, a body without the settings): the switch may have been applied all the same
   * (decision "(3.5) Stop and Resume routes"), so the page reads the settings again before showing a state.
   */
  | { kind: "reread" };

/** `POST /api/admin/stop` and `POST /api/admin/resume`; since 3.21 also `PUT /api/admin/app-ai` (same answers). */
export function switchResult(answer: ApiAnswer): SwitchResult {
  if (answer.status === 401) return { kind: "signed-out" };
  if (answer.status === 404) return { kind: "not-admin" };
  const settings = answer.status === 200 ? parseSettings(answer.body) : undefined;
  return settings ? { kind: "switched", settings } : { kind: "reread" };
}

/** The state line under the Stop button. */
export const stateText = (stopped: boolean): string => (stopped ? ADMIN_TEXTS.workshopPaused : ADMIN_TEXTS.workshopRunning);

/**
 * The state line beside "Apps may use AI" (ticket 3.21): on, off, or on but held off by the global Stop (the AI route
 * answers 503 while either is the case).
 */
export const appAiText = (settings: Pick<AdminSettings, "appAiEnabled" | "stopped">): string =>
  !settings.appAiEnabled ? ADMIN_TEXTS.appAiOff : settings.stopped ? ADMIN_TEXTS.appAiStopped : ADMIN_TEXTS.appAiOn;

/** Ticket 3.32 try 2: the state line beside "Apps may run server code" (the router and the tick refuse while off or stopped). */
export const appServersText = (settings: Pick<AdminSettings, "appServersEnabled" | "stopped">): string =>
  !settings.appServersEnabled ? ADMIN_TEXTS.appServersOff : settings.stopped ? ADMIN_TEXTS.appServersStopped : ADMIN_TEXTS.appServersOn;
