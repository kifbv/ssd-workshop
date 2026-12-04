/**
 * Ticket 3.34: apps' emails, through the workshop's sender only (phase-3d answer 6 and follow-up 12). An app's server
 * code calls `POST /api/apps/{nickname}/email` with its server key (never the edit link, never a page) and a JSON body
 * `{ "to": "<address>" | ["<address>", ...], "subject": "...", "text": "..." }`. The workshop sends it from
 * `ssd-workshop@rankly.games` through the `ssd-workshop-email` configuration set, plain text only, the subject after the
 * fixed prefix `[<nick> app] `, with a last line naming
 * the app ("Sent by the workshop app <nick> at workshop.rankly.games") and the message tag `ssd-workshop-app=<nick>`, so
 * SES's bounce and complaint events name the app (./events.ts).
 *
 *   refusals that do not depend on who the recipients are (answered at once):
 *     404 bad name . 401 not the app's server key . 415/400 body . 503 server code off . 409 sending stopped
 *     429 EMAILS_PER_APP_PER_DAY reached (one email counted per request, recipients or not) . 429 running-cost cap
 *   then the neutral part (always 202 with the same body, at ANSWER_AFTER_MS after it starts):
 *     each recipient is kept only when on the workshop's allow-list or at one of the admin's company domains; each kept
 *     recipient gets their own copy (nobody sees another's address); the others are left out silently.
 *
 * Membership never leaks: the answer, its status and its time are the same whichever recipients were kept, a send that
 * fails is not reported, and the email counts towards the day's limit even when every recipient was left out (a loop
 * probing addresses stops at 50 a day). Logs hold counts only, never an address, the subject or the text.
 */
import { checkServerKey, type AppTokenReader } from "../app-token/token.js";
import { emailCost, type RunGate } from "../app-cost/meter.js";
import { isValidEmail } from "../email.js";
import { isJsonContentType, jsonResponse, type HttpRequest, type HttpResponse } from "../http.js";
import { NICKNAME_PATTERN, SENDER_ADDRESS, SITE_DOMAIN } from "../settings.js";
import { errorName } from "../sign-in/code-request.js";
import { APP_COST_TEXTS } from "../workshop/texts.js";

export const APP_EMAIL_PATH = "/api/apps/{nickname}/email";
export const APP_EMAIL_ROUTE = `POST ${APP_EMAIL_PATH}`;
/** Follow-up 12: emails per app per UTC day (each request counts once, whatever its recipients). */
export const EMAILS_PER_APP_PER_DAY = 50;
/** Follow-up 12: recipients per email. */
export const MAX_RECIPIENTS = 10;
export const MAX_SUBJECT_CHARS = 200;
export const MAX_TEXT_CHARS = 10_000;
/** The request body (JSON text) at most; a base64 one at most 4/3 of it. */
export const MAX_REQUEST_BYTES = 64 * 1024;
/** The neutral answer goes out this long after the recipients' part starts, whatever happened (as the sign-in code). */
export const ANSWER_AFTER_MS = 3000;
/** The fields a request may hold: no html, attachments, cc, bcc, from or reply-to. */
export const EMAIL_FIELDS = ["to", "subject", "text"] as const;
/** The SES message tag naming the app on every email (and on its bounce and complaint events). */
export const APP_TAG = "ssd-workshop-app";

export const EMAIL_TEXTS = {
  notFound: "Not found.",
  serverKeyOnly: "Only the app's server code may send emails (workshop.email.send).",
  json: "Send the email as JSON (content-type: application/json).",
  fields: `Send only to, subject and text (plain text: no HTML, attachments, cc, bcc, from or reply-to).`,
  to: `Send to one address or a list of 1 to ${MAX_RECIPIENTS} addresses.`,
  tooMany: `An email may have at most ${MAX_RECIPIENTS} recipients.`,
  subject: `Send a subject of 1 to ${MAX_SUBJECT_CHARS} characters on one line.`,
  text: `Send a text of 1 to ${MAX_TEXT_CHARS} characters (plain text).`,
  off: "Server code is not switched on in the workshop yet.",
  stopped: "This app's emails are stopped because some bounced or were reported as spam. A facilitator can turn them back on.",
  daily: `This app has sent its ${EMAILS_PER_APP_PER_DAY} emails for today. It can send again after midnight UTC.`,
  limit: APP_COST_TEXTS.appLimit,
  workshopLimit: APP_COST_TEXTS.workshopLimit,
  busy: "The workshop is busy. Try again in a moment.",
  accepted: "Accepted. Only recipients on the workshop's list of colleagues or at the company's email domain get it; others are left out.",
  error: "Something went wrong on the workshop's side.",
} as const;

/** The last line of every app email. */
export const footerLine = (nickname: string): string => `Sent by the workshop app ${nickname.toLowerCase()} at ${SITE_DOMAIN}`;
/** The fixed start of every app email's subject (the app's own part follows, at most MAX_SUBJECT_CHARS), so an app can
 * never pose as another sender in the subject line (phishing hardening, 3.34 try 2). */
export const subjectPrefix = (nickname: string): string => `[${nickname.toLowerCase()} app] `;
/** The sender as recipients see it: the app's name, the workshop's address. */
export const fromHeader = (nickname: string): string => `"${nickname.toLowerCase()} (SSD Workshop app)" <${SENDER_ADDRESS}>`;

/** One copy of an email, to one recipient. */
export interface OutgoingEmail {
  app: string;
  from: string;
  to: string;
  subject: string;
  text: string;
}

export interface EmailRequest {
  to: string[];
  subject: string;
  text: string;
}

const CONTROL = /\p{Cc}/u;
const CONTROL_BUT_LINES = /[^\P{Cc}\n\t]/u;

/** The request's email, or the message saying what is wrong (never echoing what was sent). */
export function parseEmailRequest(body: Record<string, unknown>): { ok: true; email: EmailRequest } | { ok: false; message: string } {
  if (Object.keys(body).some((name) => !(EMAIL_FIELDS as readonly string[]).includes(name))) return { ok: false, message: EMAIL_TEXTS.fields };
  const rawTo = typeof body["to"] === "string" ? [body["to"]] : body["to"];
  if (!Array.isArray(rawTo) || rawTo.length === 0) return { ok: false, message: EMAIL_TEXTS.to };
  if (rawTo.length > MAX_RECIPIENTS) return { ok: false, message: EMAIL_TEXTS.tooMany };
  const to: string[] = [];
  for (const raw of rawTo) {
    if (typeof raw !== "string") return { ok: false, message: EMAIL_TEXTS.to };
    const address = raw.trim().toLowerCase();
    if (address.length > 254 || !isValidEmail(address)) return { ok: false, message: EMAIL_TEXTS.to };
    if (!to.includes(address)) to.push(address);
  }
  const subject = body["subject"];
  if (typeof subject !== "string" || subject.trim() === "" || Array.from(subject).length > MAX_SUBJECT_CHARS || CONTROL.test(subject)) {
    return { ok: false, message: EMAIL_TEXTS.subject };
  }
  const rawText = body["text"];
  if (typeof rawText !== "string") return { ok: false, message: EMAIL_TEXTS.text };
  const text = rawText.replace(/\r\n?/g, "\n");
  if (text.trim() === "" || Array.from(text).length > MAX_TEXT_CHARS || CONTROL_BUT_LINES.test(text)) return { ok: false, message: EMAIL_TEXTS.text };
  return { ok: true, email: { to, subject: subject.trim(), text } };
}

/** The copy one recipient gets: the app's text, then the footer naming the app. */
export function composeEmail(nickname: string, email: EmailRequest, to: string): OutgoingEmail {
  return {
    app: nickname.toLowerCase(),
    from: fromHeader(nickname),
    to,
    subject: `${subjectPrefix(nickname)}${email.subject}`,
    text: `${email.text.replace(/\s+$/u, "")}\n\n-- \n${footerLine(nickname)}\n`,
  };
}

/** The part after `@`, lower-cased. */
export const domainOf = (address: string): string => address.slice(address.lastIndexOf("@") + 1).toLowerCase();

/** What the route reads and writes in the table (./store.ts; a fake in tests). */
export interface AppEmailStore {
  /** True when the address has an allow-list entry (consistent read; the address is never logged). */
  isAllowListed(address: string): Promise<boolean>;
  /** The admin's company email domains (lower-case; empty when none are set). */
  companyDomains(): Promise<string[]>;
  /** True while the app's sending is stopped (bounces or spam reports), until a facilitator turns it back on. */
  isStopped(app: string): Promise<boolean>;
  /** Counts one email on the app's figure for `day`, only while under `limit` (one atomic ADD); false at the limit. */
  countEmail(app: string, day: string, limit: number): Promise<boolean>;
}

/** SES, one copy at a time (./store.ts `SesAppMailer`). */
export interface AppMailer {
  send(email: OutgoingEmail): Promise<void>;
}

export type EmailOutcome =
  | "accepted"
  | "not-found"
  | "no-key"
  | "not-json"
  | "invalid"
  | "off"
  | "stopped"
  | "daily-limit"
  | "limit"
  | "workshop-limit"
  | "busy"
  | "error";

/** One line per request: counts only (never the app's name, an address, the subject or the text). */
export interface EmailLogEntry {
  event: "app-email";
  outcome: EmailOutcome;
  status: number;
  durationMs: number;
  /** Recipients asked for (after removing repeats). */
  recipients?: number;
  /** Copies SES accepted, and copies whose send failed. */
  sent?: number;
  failed?: number;
  /** Ticket 3.33: what the email added to the app's running-cost figure. */
  costUsd?: number;
  /** The recipients' part was still running at ANSWER_AFTER_MS (its counts are unknown; the answer went out anyway). */
  late?: true;
  error?: string;
}

export interface AppEmailDeps {
  tokens: Pick<AppTokenReader, "getServerKeyHash">;
  store: AppEmailStore;
  mailer: AppMailer;
  gate: RunGate;
  /** The admin's switch "Apps may run server code" is on and the workshop is not stopped. */
  switchedOn: () => Promise<boolean>;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  log: (entry: EmailLogEntry) => void;
}

const answer = (statusCode: number, message: string): HttpResponse => jsonResponse(statusCode, { message });

/** The request's body as a JSON object, or undefined (too large, not JSON, not an object). */
function readBody(request: HttpRequest): Record<string, unknown> | undefined {
  if (typeof request.body !== "string") return undefined;
  if (request.body.length > Math.ceil(MAX_REQUEST_BYTES / 3) * 4 + 4) return undefined;
  const raw = request.isBase64Encoded === true ? Buffer.from(request.body, "base64").toString("utf8") : request.body;
  if (Buffer.byteLength(raw, "utf8") > MAX_REQUEST_BYTES) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Keeps the allowed recipients and sends each a copy; never throws, and says nothing about who was kept. */
async function deliver(nickname: string, email: EmailRequest, deps: AppEmailDeps): Promise<{ sent: number; failed: number; error?: string }> {
  let error: string | undefined;
  try {
    const domains = await deps.store.companyDomains();
    // Every address is looked up, company domain or not, so the work does not differ by domain.
    const listed = await Promise.all(email.to.map((address) => deps.store.isAllowListed(address)));
    const kept = email.to.filter((address, i) => listed[i] === true || domains.includes(domainOf(address)));
    const results = await Promise.allSettled(kept.map((address) => deps.mailer.send(composeEmail(nickname, email, address))));
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed[0] !== undefined) error = errorName(failed[0].reason);
    return { sent: results.length - failed.length, failed: failed.length, ...(error === undefined ? {} : { error }) };
  } catch (caught) {
    return { sent: 0, failed: 0, error: errorName(caught) };
  }
}

export async function handleEmailRequest(request: HttpRequest, deps: AppEmailDeps): Promise<HttpResponse> {
  const started = deps.now().getTime();
  const extra: Partial<EmailLogEntry> = {};
  const done = (response: HttpResponse, outcome: EmailOutcome): HttpResponse => {
    deps.log({ event: "app-email", outcome, status: response.statusCode, durationMs: Math.max(0, deps.now().getTime() - started), ...extra });
    return response;
  };
  try {
    const nickname = request.pathParameters?.["nickname"];
    if (typeof nickname !== "string" || !NICKNAME_PATTERN.test(nickname) || request.routeKey !== APP_EMAIL_ROUTE) return done(answer(404, EMAIL_TEXTS.notFound), "not-found");
    const app = nickname.toLowerCase();
    // The app's server key only: the edit link (a page's) and every other secret are refused alike.
    if (!(await checkServerKey(request, app, deps.tokens))) return done(answer(401, EMAIL_TEXTS.serverKeyOnly), "no-key");
    if (!isJsonContentType(request)) return done(answer(415, EMAIL_TEXTS.json), "not-json");
    const body = readBody(request);
    const parsed = body === undefined ? { ok: false as const, message: EMAIL_TEXTS.json } : parseEmailRequest(body);
    if (!parsed.ok) return done(answer(400, parsed.message), "invalid");
    const email = parsed.email;
    extra.recipients = email.to.length;
    if (!(await deps.switchedOn())) return done(answer(503, EMAIL_TEXTS.off), "off");
    if (await deps.store.isStopped(app)) return done(answer(409, EMAIL_TEXTS.stopped), "stopped");
    // One email counted per request, before anyone is looked up: a request whose recipients are all left out counts too.
    const day = deps.now().toISOString().slice(0, 10);
    if (!(await deps.store.countEmail(app, day, EMAILS_PER_APP_PER_DAY))) return done(answer(429, EMAIL_TEXTS.daily), "daily-limit");
    // Ticket 3.33: the cost of every recipient asked for (not only the kept ones, which would tell how many were kept).
    const reserved = await deps.gate.reserve(app, emailCost(email.to.length));
    if (!reserved.ok) {
      if (reserved.reason === "app-limit") return done(answer(429, EMAIL_TEXTS.limit), "limit");
      if (reserved.reason === "workshop-limit") return done(answer(429, EMAIL_TEXTS.workshopLimit), "workshop-limit");
      return done(answer(429, EMAIL_TEXTS.busy), "busy");
    }
    extra.costUsd = reserved.usd;
    // The neutral part: the same answer at the same time, whoever was kept and whatever failed. The work races the
    // deadline: what still runs then is dropped (logged as late), so a slow lookup or send never moves the answer.
    const deadline = deps.sleep(ANSWER_AFTER_MS).then(() => undefined);
    const result = await Promise.race([deliver(nickname, email, deps), deadline]);
    await deadline;
    if (result === undefined) {
      extra.late = true;
    } else {
      extra.sent = result.sent;
      extra.failed = result.failed;
      if (result.error !== undefined) extra.error = result.error;
    }
    return done(answer(202, EMAIL_TEXTS.accepted), "accepted");
  } catch (error) {
    extra.error = errorName(error);
    return done(answer(500, EMAIL_TEXTS.error), "error");
  }
}
