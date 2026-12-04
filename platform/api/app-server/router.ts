/**
 * Ticket 3.32: the page's way to its app's server code, `/api/apps/{nickname}/server[/<path>]` (any of GET, POST, PUT,
 * DELETE, and OPTIONS for the preflight). The router is the workshop's own function: it checks the request,
 * invokes `ssd-workshop-app-server-<nickname>` with a plain request (never AWS's event, never the edit link) and shapes
 * the answer. Apps run sandboxed, so every answer carries `Access-Control-Allow-Origin: *` (never with credentials).
 *
 *   request to the app's code: { method, path, query, headers: { content-type, accept }, body (text), editor }
 *   `editor` is true when the caller sent this app's edit link (`Authorization: Bearer ...`, checked like the data API).
 *   answer from it:            { status, type, body } (../app-server/wrappers.ts)
 *
 * Limits: a request body of at most MAX_REQUEST_BODY_BYTES, an answer of at most MAX_ANSWER_BODY_BYTES; the app's own
 * 10 s and 2 calls at once (Lambda); 300 calls per 5 minutes per address (WAF, edge stack). Ticket 3.33's running-cost
 * cap is `gate` (../app-cost/meter.ts): after every other check, the call's worst case (SERVER_CALL_RESERVATION_USD) is
 * reserved on the app's and all apps' figures for the UTC day; when a cap is reached the answer is 429 "limit reached
 * for today" and nothing runs (nothing is added either). After the call the reservation is settled to the router's and
 * the function's measured time (`serverCallCost`), or given back when Lambda says nothing ran (no function, throttled).
 * Try 2: before the reservation, a name without server code (no registry item `APPSERVERS` / `<nick>` with its server
 * key hash) is answered 404 without touching any figure.
 *
 * Ticket 3.32 try 2: the answer's type comes from an allow-list (ANSWER_TYPES; anything else is sent as
 * `application/octet-stream`, which a browser never runs or shows as a page), and every answer of the router, errors
 * included, carries `nosniff` and `Content-Security-Policy: sandbox; default-src 'none'` (SERVER_SECURITY_HEADERS), so
 * nothing an app's server sends is active content on the workshop's origin. Until the admin turns the switch "Apps may
 * run server code" on (`appServersEnabled`, off by default) and while the workshop is stopped, nothing runs and the page
 * gets 503 "not switched on" (`switchedOn`).
 *
 * Logs: method, outcome, status and duration only (never the nickname, path, body, answer or token).
 */
import type { HttpRequest, HttpResponse } from "../http.js";
import { checkAppWrite, readBearerToken, type AppTokenReader } from "../app-token/token.js";
import { errorName } from "../sign-in/code-request.js";
import type { WorkshopSettings } from "../workshop/settings.js";
import { SERVER_CALL_RESERVATION_USD, serverCallCost, type RunGate } from "../app-cost/meter.js";
import { APP_COST_TEXTS } from "../workshop/texts.js";
import { appServerName } from "./limits.js";

export type { RunGate } from "../app-cost/meter.js";

export const APP_SERVER_ROUTES = ["ANY /api/apps/{nickname}/server", "ANY /api/apps/{nickname}/server/{proxy+}"] as const;
/** The methods the CloudFront CORS policy for `/api/apps/*` (v3) allows: no PATCH, so the policy needs no new version. */
export const APP_SERVER_METHODS = ["GET", "POST", "PUT", "DELETE"] as const;
/** A request body: at most 256 KB of text. */
export const MAX_REQUEST_BODY_BYTES = 256 * 1024;
/** An answer: at most 1 MB (Lambda's own limit for a call's answer is 6 MB). */
export const MAX_ANSWER_BODY_BYTES = 1024 * 1024;
/** The path after `/server`: at most this long. */
export const MAX_PATH_CHARS = 512;

export const SERVER_TEXTS = {
  noServer: "This app has no server code.",
  busy: "The app's server is busy. Try again in a moment.",
  failed: "The app's server code failed or took too long.",
  /** Ticket 3.33: the app's running-cost cap for the UTC day (../workshop/texts.ts). */
  limit: APP_COST_TEXTS.appLimit,
  /** Ticket 3.33: all apps' running-cost cap for the UTC day. */
  workshopLimit: APP_COST_TEXTS.workshopLimit,
  off: "Server code is not switched on in the workshop yet.",
  tooLarge: "The request is too large (at most 256 KB).",
  notText: "Send text or JSON.",
  method: "Use GET, POST, PUT or DELETE.",
  notFound: "Not found.",
  error: "Something went wrong on the workshop's side.",
} as const;

export const CORS_HEADERS = { "access-control-allow-origin": "*" } as const;
/** Ticket 3.32 try 2: on every answer of the router, so no answer can run as a page or a script on the workshop's origin. */
export const SERVER_SECURITY_HEADERS = { "x-content-type-options": "nosniff", "content-security-policy": "sandbox; default-src 'none'" } as const;
/**
 * Ticket 3.32 try 2 (decision "(3.32) Answer types"): the only content types an app's server may answer with, all text
 * (the answer's body is always text; images go through workshop.media), sent with `charset=utf-8`. Any other type (HTML, XML, XSL, SVG, scripts, styles, multipart, a malformed
 * one) is sent as FALLBACK_ANSWER_TYPE.
 */
export const ANSWER_TYPES = ["application/json", "text/plain", "text/csv"] as const;
export const FALLBACK_ANSWER_TYPE = "application/octet-stream";
export const PREFLIGHT_HEADERS = {
  ...CORS_HEADERS,
  "access-control-allow-methods": APP_SERVER_METHODS.join(", "),
  "access-control-allow-headers": "content-type, accept, authorization",
  "access-control-max-age": "600",
  "cache-control": "no-store",
} as const;

/** The event's parts the router reads beyond HttpRequest (payload 2.0). */
export interface ServerEvent extends HttpRequest {
  requestContext?: { http?: { method?: string } };
}

/** What the app's function answered. */
export type InvokeResult = { kind: "ok"; payload: string } | { kind: "missing" } | { kind: "busy" } | { kind: "failed" };

/** Lambda, as the router and the schedule tick use it. */
export interface AppServerInvoker {
  /** A call that waits for the answer (`RequestResponse`). */
  call(functionName: string, payload: string): Promise<InvokeResult>;
  /** A call that does not wait (`Event`): schedules. */
  start(functionName: string, payload: string): Promise<InvokeResult>;
}

/** A gate that never counts or refuses: only for the local eval's router and tests that do not look at costs. */
export const ALWAYS_OPEN: RunGate = {
  reserve: (_nickname, usd) => Promise.resolve({ ok: true, day: "open", usd }),
  settle: () => Promise.resolve(),
};

/** Ticket 3.32 try 2: server code may run while the admin's switch is on and the workshop is not stopped. */
export const serverCodeOn = (settings: Pick<WorkshopSettings, "appServersEnabled" | "stopped">): boolean => settings.appServersEnabled && !settings.stopped;

export type ServerOutcome = "ok" | "preflight" | "no-server" | "busy" | "failed" | "limit" | "workshop-limit" | "off" | "too-large" | "not-text" | "method" | "not-found" | "bad-answer" | "error";
export interface ServerLogEntry {
  event: "app-server";
  method: string;
  outcome: ServerOutcome;
  status: number;
  durationMs: number;
  /** Ticket 3.33: what the call added to the app's figure, in dollars (after the settlement). */
  costUsd?: number;
  error?: string;
}

export interface ServerDeps {
  invoker: AppServerInvoker;
  tokens: AppTokenReader;
  gate: RunGate;
  /** Ticket 3.32 try 2: the admin's switch "Apps may run server code" is on and the workshop is not stopped. */
  switchedOn: () => Promise<boolean>;
  now: () => Date;
  log: (entry: ServerLogEntry) => void;
}

const NICKNAME = /^[A-Za-z0-9-]{3,20}$/;
const TEXT_TYPES: readonly string[] = ["application/json", "text/plain", "text/csv"];

/** The type the router sends for the type the app gave: an ANSWER_TYPES entry (text ones in UTF-8), else FALLBACK_ANSWER_TYPE. */
export function answerType(given: unknown): string {
  if (typeof given !== "string") return FALLBACK_ANSWER_TYPE;
  const essence = given.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!(ANSWER_TYPES as readonly string[]).includes(essence)) return FALLBACK_ANSWER_TYPE;
  return TEXT_TYPES.includes(essence) ? `${essence}; charset=utf-8` : essence;
}

const answer = (statusCode: number, message: string): HttpResponse => ({
  statusCode,
  headers: { "content-type": "application/json", "cache-control": "no-store", ...SERVER_SECURITY_HEADERS, ...CORS_HEADERS },
  body: JSON.stringify({ message }),
});

/** The request body as text: undefined when too large, null when not UTF-8. */
function bodyText(event: HttpRequest): string | undefined | null {
  if (typeof event.body !== "string" || event.body === "") return "";
  if (event.isBase64Encoded === true) {
    if (event.body.length > Math.ceil(MAX_REQUEST_BODY_BYTES / 3) * 4 + 4) return undefined;
    const bytes = Buffer.from(event.body, "base64");
    if (bytes.length > MAX_REQUEST_BODY_BYTES) return undefined;
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return null;
    }
  }
  return Buffer.byteLength(event.body, "utf8") > MAX_REQUEST_BODY_BYTES ? undefined : event.body;
}

/** The app's answer, read strictly. */
function readAnswer(payload: string): { status: number; type: string; body: string } | undefined {
  if (Buffer.byteLength(payload, "utf8") > MAX_ANSWER_BODY_BYTES + 4096) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") return undefined;
  const { status, type, body } = parsed as Record<string, unknown>;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 200 || status > 599) return undefined;
  if (typeof body !== "string" || Buffer.byteLength(body, "utf8") > MAX_ANSWER_BODY_BYTES) return undefined;
  return { status, type: answerType(type), body };
}

export async function handleServerRequest(event: ServerEvent, deps: ServerDeps): Promise<HttpResponse> {
  const started = deps.now().getTime();
  const method = (event.requestContext?.http?.method ?? event.routeKey?.split(" ")[0] ?? "").toUpperCase();
  let costUsd: number | undefined;
  const done = (response: HttpResponse, outcome: ServerOutcome, error?: string): HttpResponse => {
    deps.log({
      event: "app-server",
      method: (APP_SERVER_METHODS as readonly string[]).includes(method) || method === "OPTIONS" ? method : "other",
      outcome,
      status: response.statusCode,
      durationMs: Math.max(0, deps.now().getTime() - started),
      ...(costUsd === undefined ? {} : { costUsd }),
      ...(error === undefined ? {} : { error }),
    });
    return response;
  };
  try {
    const nickname = event.pathParameters?.["nickname"];
    const sub = event.pathParameters?.["proxy"] ?? "";
    if (typeof nickname !== "string" || !NICKNAME.test(nickname) || sub.length > MAX_PATH_CHARS) return done(answer(404, SERVER_TEXTS.notFound), "not-found");
    if (method === "OPTIONS") return done({ statusCode: 204, headers: { ...PREFLIGHT_HEADERS, ...SERVER_SECURITY_HEADERS } }, "preflight");
    if (!(APP_SERVER_METHODS as readonly string[]).includes(method)) return done(answer(405, SERVER_TEXTS.method), "method");
    const body = bodyText(event);
    if (body === undefined) return done(answer(413, SERVER_TEXTS.tooLarge), "too-large");
    if (body === null) return done(answer(415, SERVER_TEXTS.notText), "not-text");
    // Ticket 3.32 try 2: nothing runs until the admin switches server code on (cost before 3.33's cap).
    if (!(await deps.switchedOn())) return done(answer(503, SERVER_TEXTS.off), "off");
    // Try 2: only an app with server code (its registry item, the one the write check reads for the server key) gets a
    // reservation, so a caller cannot make figures under made-up names or load the all-apps figure with them.
    if ((await deps.tokens.getServerKeyHash(nickname.toLowerCase())) === undefined) return done(answer(404, SERVER_TEXTS.noServer), "no-server");
    const editor = readBearerToken(event) === undefined ? false : (await checkAppWrite(event, nickname, deps.tokens)).ok;
    const headers: Record<string, string> = {};
    for (const name of ["content-type", "accept"]) {
      const value = event.headers?.[name];
      if (typeof value === "string") headers[name] = value.slice(0, 256);
    }
    const query: Record<string, string> = {};
    for (const [name, value] of Object.entries(event.queryStringParameters ?? {})) if (typeof value === "string") query[name] = value;
    const request = { method, path: `/${sub}`, query, headers, body, editor };
    // Ticket 3.33: the worst case is reserved last, after every refusal that can come first, so a refused call adds nothing.
    const reserved = await deps.gate.reserve(nickname.toLowerCase(), SERVER_CALL_RESERVATION_USD);
    if (!reserved.ok) {
      if (reserved.reason === "app-limit") return done(answer(429, SERVER_TEXTS.limit), "limit");
      if (reserved.reason === "workshop-limit") return done(answer(429, SERVER_TEXTS.workshopLimit), "workshop-limit");
      return done(answer(429, SERVER_TEXTS.busy), "busy");
    }
    // Counted while the call is out: the reservation (the most it can cost), until the settlement below corrects it.
    costUsd = reserved.usd;
    const callStarted = deps.now().getTime();
    const result = await deps.invoker.call(appServerName(nickname), JSON.stringify(request));
    const ended = deps.now().getTime();
    // Nothing ran (no function, or Lambda throttled it): the reservation goes back. Otherwise the measured time counts.
    const cost = result.kind === "missing" || result.kind === "busy" ? 0 : serverCallCost(ended - started, ended - callStarted);
    await deps.gate.settle(nickname.toLowerCase(), reserved, cost);
    costUsd = cost;
    if (result.kind === "missing") return done(answer(404, SERVER_TEXTS.noServer), "no-server");
    if (result.kind === "busy") return done(answer(429, SERVER_TEXTS.busy), "busy");
    if (result.kind === "failed") return done(answer(502, SERVER_TEXTS.failed), "failed");
    const read = readAnswer(result.payload);
    if (read === undefined) return done(answer(502, SERVER_TEXTS.failed), "bad-answer");
    return done(
      { statusCode: read.status, headers: { "content-type": read.type, "cache-control": "no-store", ...SERVER_SECURITY_HEADERS, ...CORS_HEADERS }, body: read.body },
      "ok",
    );
  } catch (error) {
    return done(answer(500, SERVER_TEXTS.error), "error", errorName(error));
  }
}

/** The request a schedule sends: no body, no headers, never an editor. */
export function scheduledRequest(name: string): string {
  return JSON.stringify({ method: "SCHEDULE", path: "/", query: {}, headers: {}, body: "", editor: false, schedule: name });
}
