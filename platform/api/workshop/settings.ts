// Workshop settings and per-person limits (ticket 3.2): the caps the admin sets, their defaults and ranges, and the
// per-participant limit fields, as every phase 3 ticket reads them. Pure: no AWS client here (the table access is in
// ./store.ts), so workers, the launcher and pages can share it.
import type { AttributeValue } from "@aws-sdk/client-dynamodb";

/** The caps in the one `SETTINGS` item (keys.ts `settingsKey`), plus the global Stop switch (ticket 3.5). */
export interface WorkshopSettings {
  /** US dollars of AI spend per participant (conversation and builds), before any extra budget. */
  aiBudgetUsd: number;
  /**
   * Change requests each participant may have built (ticket 3.6). Ticket 3.29: NO_CHANGE_LIMIT (0, the default) means no
   * limit by count: changes are limited by the dollar budget only; 1 to 20 is a facilitator's cap.
   */
  changeRequestsPerPerson: number;
  /** Builds running at once (ticket 3.4). */
  buildsAtOnce: number;
  /**
   * Ticket 3.33: US dollars one app may spend per UTC day on running costs (AI, server code, schedules, storage writes,
   * sending; phase-3d answer 2: $1). At it, the app's server code, schedules and AI pause until midnight UTC.
   */
  appDailyCapUsd: number;
  /** Ticket 3.33: US dollars all apps together may spend per UTC day on running costs (phase-3d answer 2: $15). */
  allAppsDailyCapUsd: number;
  /** The admin's global Stop (ticket 3.5): AI calls and builds wait while it is on. */
  stopped: boolean;
  /**
   * Ticket 3.5: ISO 8601, when the admin last pressed Resume (absent before the first Resume). The launcher's check counts
   * a queued build's wait from its place in the line or from this time, whichever is later, so a Stop never makes
   * waiting builds run into the queued time limit.
   */
  resumedAt?: string;
  /**
   * Ticket 3.21: the admin's switch "Apps may use AI" (off by default and when missing or malformed). The AI tasks for
   * apps run only while it is on and `stopped` is off.
   */
  appAiEnabled: boolean;
  /**
   * Ticket 3.32 try 2: the admin's switch "Apps may run server code" (off by default and when missing or malformed). Apps'
   * server code and schedules run only while it is on and `stopped` is off; Franck turns it on once ticket 3.33's
   * running-cost cap is merged (decision "(3.32) Server code switch").
   */
  appServersEnabled: boolean;
}

/** The caps the admin changes with `PUT /api/admin/settings` (Stop has its own routes, ticket 3.5). */
export type WorkshopCaps = Omit<WorkshopSettings, "stopped" | "resumedAt" | "appAiEnabled" | "appServersEnabled">;

/** Ticket 3.29: `changeRequestsPerPerson` with this value sets no limit by count (the dollar budget still applies). */
export const NO_CHANGE_LIMIT = 0;

/** Ticket 3.29: whether a participant has used every change their cap allows (never, when the cap is NO_CHANGE_LIMIT). */
export function changeLimitReached(used: number, cap: number): boolean {
  return cap !== NO_CHANGE_LIMIT && used >= cap;
}

/**
 * What every reader gets when the item, or one of its values, is missing: $10 (ticket 3.29, Franck's answer 2; was $5),
 * no limit on changes by count (ticket 3.29; was 5), 15 builds, $1 per app and $15 for all apps a day (ticket 3.33), Stop
 * off, apps' AI and server code off.
 */
export const DEFAULT_SETTINGS: Readonly<WorkshopSettings> = Object.freeze({
  aiBudgetUsd: 10,
  changeRequestsPerPerson: NO_CHANGE_LIMIT,
  buildsAtOnce: 15,
  appDailyCapUsd: 1,
  allAppsDailyCapUsd: 15,
  stopped: false,
  appAiEnabled: false,
  appServersEnabled: false,
});

/** The allowed range of each cap (inclusive); the counts are whole numbers. */
export const CAP_RANGES = {
  aiBudgetUsd: { min: 0, max: 50, whole: false },
  changeRequestsPerPerson: { min: 0, max: 20, whole: true },
  buildsAtOnce: { min: 1, max: 30, whole: true },
  // Ticket 3.33 (please veto): up to $5 per app and $15 for all apps a day (try 2: $15 is the figure Franck approved;
  // raising that ceiling is his call, CLAUDE.md stop rule 3); 0 pauses every app's running costs.
  appDailyCapUsd: { min: 0, max: 5, whole: false },
  allAppsDailyCapUsd: { min: 0, max: 15, whole: false },
} as const satisfies Record<keyof WorkshopCaps, { min: number; max: number; whole: boolean }>;

export const CAP_NAMES = Object.keys(CAP_RANGES) as (keyof WorkshopCaps)[];

function inRange(name: keyof WorkshopCaps, value: unknown): value is number {
  const range = CAP_RANGES[name];
  if (typeof value !== "number" || !Number.isFinite(value)) return false;
  if (range.whole && !Number.isInteger(value)) return false;
  return value >= range.min && value <= range.max;
}

/** Dollars kept to whole cents (a budget of 4.999 is stored as 5). */
export const toCents = (dollars: number): number => Math.round(dollars * 100) / 100;

/**
 * The caps from a request body: all present and in range, or the names of the ones that are not (missing, not a
 * number, a fraction where a whole number is needed, or out of range). Other fields are ignored. The budget is kept to
 * whole cents.
 */
export function parseCaps(body: Record<string, unknown>): { ok: true; caps: WorkshopCaps } | { ok: false; invalid: (keyof WorkshopCaps)[] } {
  const invalid = CAP_NAMES.filter((name) => !inRange(name, body[name]));
  if (invalid.length > 0) return { ok: false, invalid };
  return {
    ok: true,
    caps: {
      aiBudgetUsd: toCents(body["aiBudgetUsd"] as number),
      changeRequestsPerPerson: body["changeRequestsPerPerson"] as number,
      buildsAtOnce: body["buildsAtOnce"] as number,
      appDailyCapUsd: toCents(body["appDailyCapUsd"] as number),
      allAppsDailyCapUsd: toCents(body["allAppsDailyCapUsd"] as number),
    },
  };
}

/**
 * The settings from the `SETTINGS` item as DynamoDB returns it: each value that is missing or out of range reads as its
 * default, so a missing item reads as DEFAULT_SETTINGS and nobody can be stopped or blocked by a malformed value.
 */
export function settingsFromItem(item: Record<string, AttributeValue> | undefined): WorkshopSettings {
  const cap = (name: keyof WorkshopCaps): number => {
    const raw = item?.[name]?.N;
    const value = raw === undefined ? undefined : Number(raw);
    return inRange(name, value) ? value : DEFAULT_SETTINGS[name];
  };
  // Ticket 3.5: a time that does not read as one is left out (a malformed value never delays or fails a build).
  const resumedRaw = item?.["resumedAt"]?.S;
  const resumedAt = resumedRaw !== undefined && Number.isFinite(Date.parse(resumedRaw)) ? resumedRaw : undefined;
  return {
    aiBudgetUsd: cap("aiBudgetUsd"),
    changeRequestsPerPerson: cap("changeRequestsPerPerson"),
    buildsAtOnce: cap("buildsAtOnce"),
    appDailyCapUsd: cap("appDailyCapUsd"),
    allAppsDailyCapUsd: cap("allAppsDailyCapUsd"),
    stopped: item?.["stopped"]?.BOOL === true,
    appAiEnabled: item?.["appAiEnabled"]?.BOOL === true,
    appServersEnabled: item?.["appServersEnabled"]?.BOOL === true,
    ...(resumedAt === undefined ? {} : { resumedAt }),
  };
}

/**
 * A participant's own limit fields on their profile (`PARTICIPANT#<id>` / `PROFILE`, ticket 3.2). Profiles from before
 * this ticket have none of them and read as no extra budget, not paused, no change used and no `stepSince`.
 */
export interface ParticipantLimits {
  /** US dollars a facilitator granted on top of the budget (ticket 3.10: $2 a press). */
  extraBudget: number;
  /** A facilitator's Pause (ticket 3.10): the next AI call and build wait. */
  paused: boolean;
  /** Change requests built so far (ticket 3.6). */
  changeRequestsUsed: number;
  /** ISO 8601: when `step` last changed (absent on profiles whose step has not changed since ticket 3.2). */
  stepSince?: string;
}

/** The profile attribute names of ParticipantLimits (each update that sets one names it in its role's list). */
export const PARTICIPANT_LIMIT_ATTRIBUTES = ["extraBudget", "paused", "changeRequestsUsed", "stepSince"] as const;

export function limitsFromItem(item: Record<string, AttributeValue> | undefined): ParticipantLimits {
  const count = (name: string): number => {
    const value = Number(item?.[name]?.N);
    return Number.isFinite(value) && value > 0 ? value : 0;
  };
  const stepSince = item?.["stepSince"]?.S;
  return {
    extraBudget: count("extraBudget"),
    paused: item?.["paused"]?.BOOL === true,
    changeRequestsUsed: Math.floor(count("changeRequestsUsed")),
    ...(stepSince === undefined ? {} : { stepSince }),
  };
}

/** The budget a participant may spend: the workshop's per-person budget plus their extra budget. */
export function budgetFor(settings: Pick<WorkshopSettings, "aiBudgetUsd">, limits: Pick<ParticipantLimits, "extraBudget">): number {
  return toCents(settings.aiBudgetUsd + limits.extraBudget);
}

/**
 * Ticket 3.34: the company's email domains, an admin setting (`appEmailDomains` on `SETTINGS`, a list; empty by default).
 * Apps' emails reach an address only when it is on the workshop's allow-list or its domain (after the `@`, exactly,
 * lower-cased; no subdomains) is one of these. The company's domain is not known to the workshop: Franck sets it.
 */
export const MAX_EMAIL_DOMAINS = 10;
const EMAIL_DOMAIN_PATTERN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * Ticket 3.34 try 2: public webmail domains, refused as company domains (anyone can have an address there, so naming
 * one would open apps' emails to the world); a subdomain of any of them is refused too. An entry `<name>.*` (try 3)
 * stands for every country domain of that service: `<name>.<tld>` (gmx.de, hotmail.fr) or `<name>.<sld>.<cctld>` where
 * `<sld>` is one of WEBMAIL_SECOND_LEVEL (yahoo.co.uk, yahoo.com.br), so a company's own `gmx.mycorp.com` stays allowed.
 */
export const PUBLIC_WEBMAIL_DOMAINS = [
  "gmail.com",
  "googlemail.com",
  "outlook.*",
  "hotmail.*",
  "live.*",
  "msn.com",
  "yahoo.*",
  "ymail.com",
  "icloud.com",
  "me.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "tutanota.com",
  "zoho.com",
  "mail.com",
  "gmx.*",
  "web.de",
  "t-online.de",
  "posteo.de",
  "freenet.de",
  "yandex.*",
  "mail.ru",
  "orange.fr",
  "free.fr",
  "wanadoo.fr",
  "laposte.net",
] as const;

/** The second-level labels a `<name>.*` entry accepts before a country domain (yahoo.co.uk, yahoo.com.br). */
const WEBMAIL_SECOND_LEVEL: readonly string[] = ["co", "com", "net", "org"];

/** True when the domain (lower-case) is, or is under, a public webmail domain. */
export function isPublicWebmailDomain(domain: string): boolean {
  const labels = domain.split(".");
  return PUBLIC_WEBMAIL_DOMAINS.some((entry) => {
    if (entry.endsWith(".*")) {
      const name = entry.slice(0, -2);
      const at = labels.lastIndexOf(name);
      if (at < 0) return false;
      const after = labels.length - at - 1;
      return after === 1 || (after === 2 && WEBMAIL_SECOND_LEVEL.includes(labels[at + 1] ?? ""));
    }
    return domain === entry || domain.endsWith(`.${entry}`);
  });
}

/**
 * The domains from a request (`["example.com", ...]`, trimmed, lower-cased, repeats removed); `invalid` when not a list of
 * up to MAX_EMAIL_DOMAINS domain names, `webmail` when one is a public webmail domain (3.34 try 2).
 */
export function parseEmailDomains(value: unknown): { ok: true; domains: string[] } | { ok: false; reason: "invalid" | "webmail" } {
  if (!Array.isArray(value) || value.length > MAX_EMAIL_DOMAINS) return { ok: false, reason: "invalid" };
  const domains: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") return { ok: false, reason: "invalid" };
    const domain = raw.trim().toLowerCase();
    if (!EMAIL_DOMAIN_PATTERN.test(domain)) return { ok: false, reason: "invalid" };
    if (!domains.includes(domain)) domains.push(domain);
  }
  if (domains.some(isPublicWebmailDomain)) return { ok: false, reason: "webmail" };
  return { ok: true, domains };
}

/** The stored domains (a list of strings); malformed entries are left out, a missing or malformed value is none. */
export function emailDomainsFromItem(item: Record<string, AttributeValue> | undefined): string[] {
  const list = item?.["appEmailDomains"]?.L;
  if (list === undefined) return [];
  const domains = list.flatMap((v) => (typeof v.S === "string" && EMAIL_DOMAIN_PATTERN.test(v.S) ? [v.S] : []));
  return [...new Set(domains)].slice(0, MAX_EMAIL_DOMAINS);
}
