// The Secrets card of steps 2 and 4 (ticket 3.31): the rules for each answer of `/api/secrets` and what each row shows.
// A secret's value never passes through this file: the page reads it from the password field, sends it once with PUT
// and clears the field. Answers carry names, purposes and dates only.
import { MESSAGES, messageOf, type ApiAnswer, type Show, type Tone } from "./flow.js";
import { SECRET_TEXTS, secretSetOnText } from "../../api/workshop/texts.js";

/** One row of the card: a name the spec lists (or a stored one it no longer lists), what it is for, and when it was set. */
export interface SecretRow {
  name: string;
  purpose: string;
  inSpec: boolean;
  /** ISO 8601, or null when not set yet. */
  setAt: string | null;
}

/** The same rule as the API's (`SECRET_NAME_PATTERN`): capitals, digits and `_`, starting with a letter, at most 64. */
const NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

/** The card's own words (button labels stay here; messages come from texts.ts). */
export const SECRETS_CARD_TEXTS = {
  notSet: "Not set yet",
  notInSpec: "No longer in your spec: remove it if your app does not need it.",
  confirm: (name: string) => `Remove ${name}? Your app can no longer use it until you type it again.`,
  saved: SECRET_TEXTS.saved,
  removed: SECRET_TEXTS.removed,
  empty: "Type the value first.",
} as const;

const show = (message: string, tone: Tone = "error"): Show => ({ kind: "show", message, tone });

function common(answer: ApiAnswer): Show {
  if (answer.status === 429) return show(MESSAGES.retry, "info");
  if (answer.status === 0) return show(MESSAGES.offline);
  return show(MESSAGES.failed);
}

const record = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const isIsoDate = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(new Date(v).getTime());

/** Whether a spec's text has a "## Secrets" heading (step 2 asks the API only then). */
export function hasSecretsSection(specText: string): boolean {
  return /^##[ \t]+secrets[ \t]*$/im.test(specText);
}

/** `GET /api/secrets`: the rows, in the API's order; a malformed row is left out. */
export function secretsResult(answer: ApiAnswer): { kind: "list"; secrets: SecretRow[] } | { kind: "signed-out" } | Show {
  if (answer.status === 401) return { kind: "signed-out" };
  if (answer.status !== 200) return common(answer);
  const list = record(answer.body)?.["secrets"];
  if (!Array.isArray(list)) return show(MESSAGES.failed);
  const secrets: SecretRow[] = [];
  for (const item of list) {
    const r = record(item);
    const name = r?.["name"];
    if (r === undefined || typeof name !== "string" || !NAME.test(name) || secrets.some((s) => s.name === name)) continue;
    const purpose = typeof r["purpose"] === "string" ? r["purpose"] : "";
    const setAt = isIsoDate(r["setAt"]) ? r["setAt"] : null;
    secrets.push({ name, purpose, inSpec: r["inSpec"] !== false, setAt });
  }
  return { kind: "list", secrets };
}

/** `PUT /api/secrets/{name}` and `DELETE /api/secrets/{name}`: the new date (null once removed), or why not. */
export function secretChangeResult(answer: ApiAnswer): { kind: "done"; setAt: string | null } | { kind: "refused"; message: string } | { kind: "signed-out" } | Show {
  if (answer.status === 200) {
    const setAt = record(answer.body)?.["setAt"];
    if (setAt === null) return { kind: "done", setAt: null };
    return isIsoDate(setAt) ? { kind: "done", setAt } : show(MESSAGES.failed);
  }
  if (answer.status === 401) return { kind: "signed-out" };
  if (answer.status === 400 || answer.status === 404 || answer.status === 409 || answer.status === 413 || answer.status === 415) {
    return { kind: "refused", message: messageOf(answer.body) ?? MESSAGES.failed };
  }
  return common(answer);
}

/** What one row shows: its status line, and the value field (not set yet, or Replace pressed) or Replace and Remove. */
export function secretRowView(row: SecretRow, replacing: boolean): { status: string; showField: boolean; showReplace: boolean; showCancel: boolean; note?: string } {
  const set = row.setAt !== null;
  return {
    status: set ? secretSetOnText(row.setAt ?? "") : SECRETS_CARD_TEXTS.notSet,
    // A stored secret the spec no longer names can only be removed (the API refuses a save for it).
    showField: row.inSpec && (!set || replacing),
    showReplace: set && row.inSpec && !replacing,
    showCancel: set && replacing,
    ...(row.inSpec ? {} : { note: SECRETS_CARD_TEXTS.notInSpec }),
  };
}

/** A label that says which secret a control acts on (several rows share the words "Save" and "Remove"). */
export const secretControlLabel = (action: string, name: string): string => `${action} ${name}`;

/** The path of one secret (the name passed the pattern, so it needs no escaping, but encode anyway). */
export const secretPath = (name: string): string => `/api/secrets/${encodeURIComponent(name)}`;

/** A signature of the rows, so the card is rebuilt only when the list itself changes. */
export const secretsKey = (rows: readonly SecretRow[]): string => rows.map((r) => `${r.name}|${r.inSpec ? 1 : 0}|${r.setAt ?? ""}|${r.purpose}`).join("\n");
