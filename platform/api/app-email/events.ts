/**
 * Ticket 3.34: SES's bounce and complaint events for apps' emails. The `ssd-workshop-email` configuration set sends them
 * to EventBridge's default bus (access stack `SesEmailEvents`); the rule `ssd-workshop-email-events` (access stack) passes
 * only events of that set that carry the app tag (`ssd-workshop-app`), so the sign-in codes' events never reach this
 * function. Each event counts on the app's day item; at BOUNCES_TO_STOP permanent bounces or COMPLAINTS_TO_STOP spam
 * reports in a UTC day, or BOUNCES_TO_STOP_IN_TOTAL permanent bounces since the last turn-on (3.34 try 2: a running total
 * on the `STOP` item, which the turn-on deletes, so an app cannot stay just under the daily threshold for ever), the
 * app's sending stops (`APPEMAIL#<nick>` / `STOP`, its `status` set) until a facilitator turns it back on.
 *
 * An event holds the recipients' addresses (`mail.destination`, `bounce.bouncedRecipients`, ...): they are never read,
 * stored or logged. Only the event type, the bounce type and the app tag are read.
 */
import { NICKNAME_PATTERN } from "../settings.js";
import { APP_TAG } from "./email.js";

/** Permanent bounces per app per UTC day that stop its sending (please veto). */
export const BOUNCES_TO_STOP = 3;
/** Permanent bounces per app in total since its sending was last turned on that stop it (3.34 try 2, please veto). */
export const BOUNCES_TO_STOP_IN_TOTAL = 5;
/** Spam reports per app per UTC day that stop its sending (please veto). */
export const COMPLAINTS_TO_STOP = 1;
/** The configuration set every workshop email names. */
export const EMAIL_CONFIGURATION_SET = "ssd-workshop-email";

export type EmailEventKind = "bounce" | "complaint";

/** The few fields read from an EventBridge event of SES (source `aws.ses`, `detail` = SES's event record). */
export interface SesEventBridgeEvent {
  source?: unknown;
  "detail-type"?: unknown;
  detail?: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const firstTag = (tags: Record<string, unknown>, name: string): string | undefined => {
  const value = tags[name];
  return Array.isArray(value) && typeof value[0] === "string" ? value[0] : undefined;
};

/**
 * The app and the kind of an event, or why it is ignored: `other` (not a workshop app's bounce or complaint), `soft` (a
 * transient or undetermined bounce: a full mailbox is not the app's fault).
 */
export function readEmailEvent(event: SesEventBridgeEvent): { ok: true; app: string; kind: EmailEventKind } | { ok: false; reason: "other" | "soft" } {
  if (event.source !== "aws.ses" || !isRecord(event.detail)) return { ok: false, reason: "other" };
  const detail = event.detail;
  const tags = isRecord(detail["mail"]) && isRecord(detail["mail"]["tags"]) ? detail["mail"]["tags"] : undefined;
  if (tags === undefined || firstTag(tags, "ses:configuration-set") !== EMAIL_CONFIGURATION_SET) return { ok: false, reason: "other" };
  const app = firstTag(tags, APP_TAG);
  if (app === undefined || !NICKNAME_PATTERN.test(app)) return { ok: false, reason: "other" };
  const type = detail["eventType"] ?? detail["notificationType"];
  if (type === "Complaint") return { ok: true, app: app.toLowerCase(), kind: "complaint" };
  if (type !== "Bounce") return { ok: false, reason: "other" };
  const bounceType = isRecord(detail["bounce"]) ? detail["bounce"]["bounceType"] : undefined;
  if (bounceType !== "Permanent") return { ok: false, reason: "soft" };
  return { ok: true, app: app.toLowerCase(), kind: "bounce" };
}

/** Whether a day's count of this kind stops the app's sending. */
export const reachesStop = (kind: EmailEventKind, count: number): boolean => count >= (kind === "bounce" ? BOUNCES_TO_STOP : COMPLAINTS_TO_STOP);

/** The table side (./store.ts; a fake in tests). */
export interface EmailEventStore {
  /** Adds one to the app's `bounces` or `complaints` for `day` (atomic ADD) and gives the new count. */
  countEvent(app: string, day: string, kind: EmailEventKind): Promise<number>;
  /** Adds one to the app's running total of permanent bounces since the last turn-on (on `STOP`) and gives the new total. */
  countBounceTotal(app: string): Promise<number>;
  /** Stops the app's sending (a no-op when already stopped: the first stop's time and reason stay). */
  stopSending(app: string, kind: EmailEventKind, nowIso: string): Promise<void>;
}

/** One line per event: the kind, the app's name and whether sending stopped. Never an address. */
export interface EmailEventLogEntry {
  event: "app-email-event";
  outcome: "counted" | "stopped" | "ignored" | "soft-bounce" | "error";
  kind?: EmailEventKind;
  app?: string;
  count?: number;
  /** Permanent bounces since the last turn-on (bounces only). */
  total?: number;
  error?: string;
}

export interface EmailEventDeps {
  store: EmailEventStore;
  now: () => Date;
  log: (entry: EmailEventLogEntry) => void;
}

/** Counts one event and stops the app's sending at the threshold. Table errors are thrown (EventBridge tries again). */
export async function handleEmailEvent(event: SesEventBridgeEvent, deps: EmailEventDeps): Promise<void> {
  const read = readEmailEvent(event);
  if (!read.ok) {
    deps.log({ event: "app-email-event", outcome: read.reason === "soft" ? "soft-bounce" : "ignored" });
    return;
  }
  const now = deps.now();
  const count = await deps.store.countEvent(read.app, now.toISOString().slice(0, 10), read.kind);
  const total = read.kind === "bounce" ? await deps.store.countBounceTotal(read.app) : undefined;
  const totals = total === undefined ? {} : { total };
  if (reachesStop(read.kind, count) || (total !== undefined && total >= BOUNCES_TO_STOP_IN_TOTAL)) {
    await deps.store.stopSending(read.app, read.kind, now.toISOString());
    deps.log({ event: "app-email-event", outcome: "stopped", kind: read.kind, app: read.app, count, ...totals });
    return;
  }
  deps.log({ event: "app-email-event", outcome: "counted", kind: read.kind, app: read.app, count, ...totals });
}
