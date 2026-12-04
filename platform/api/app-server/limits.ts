/**
 * Ticket 3.32: the limits on an app's server code (phase-3d.md "Limits on server code", approved by Franck 2026-12-03,
 * follow-up 11) and the rules for its schedules. Pure: the deployer, the deploy check, the router and the schedule tick
 * all read them from here, and infra/lib/config.ts holds the same numbers for the synth test.
 *
 *   server/index.mjs   Node.js: `export async function handle(request) { ... }`
 *   server/main.py     Python: `def handle(request): ...`
 *   server/schedules.json (optional): `[{ "name": "refresh", "every": 60 }]`, minutes
 */

/** Run time per call: 10 s (Lambda timeout). */
export const SERVER_TIMEOUT_SECONDS = 10;
/** Memory: 256 MB. */
export const SERVER_MEMORY_MB = 256;
/** Calls running at once per app (reserved concurrency): 2. */
export const SERVER_RESERVED_CONCURRENCY = 2;
/** The `server/` folder's files together: at most 10 MB (the zip is smaller). */
export const MAX_SERVER_BYTES = 10 * 1024 * 1024;
/** At most 3 schedules per app. */
export const MAX_SCHEDULES = 3;
/** A schedule runs at most every 15 minutes: the tick's period, and the unit of `every`. */
export const SCHEDULE_TICK_MINUTES = 15;
/** At most once a day (1,440 minutes): a longer period is not offered. */
export const MAX_SCHEDULE_MINUTES = 24 * 60;
/** Server code logs are kept 3 days. */
export const SERVER_LOG_RETENTION_DAYS = 3;

/** The folder the builder writes server code into; nothing in it is published on the app's page. */
export const SERVER_FOLDER = "server";
/** The entry file of each runtime, inside SERVER_FOLDER. */
export const SERVER_ENTRIES = { node: "server/index.mjs", python: "server/main.py" } as const;
export type ServerRuntime = keyof typeof SERVER_ENTRIES;
/** The Lambda runtime of each (managed runtimes only, no containers). */
export const LAMBDA_RUNTIMES: Record<ServerRuntime, string> = { node: "nodejs22.x", python: "python3.13" };
/** The optional schedules file. */
export const SCHEDULES_FILE = "server/schedules.json";
/** File types allowed in SERVER_FOLDER besides the app's own (ALLOWED_EXTENSIONS). */
export const SERVER_EXTENSIONS = [".mjs", ".py"] as const;

/** A schedule's name: lower-case letters, digits and dashes, starting with a letter, at most 32. */
export const SCHEDULE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

export interface Schedule {
  name: string;
  /** Minutes between runs: a multiple of 15, from 15 to 1,440. */
  every: number;
}

export type ScheduleParse = { ok: true; schedules: Schedule[] } | { ok: false; reason: string };

export const SCHEDULES_REASON =
  'server/schedules.json must be a list of at most 3 schedules like [{ "name": "refresh", "every": 60 }]: a name of lower-case letters, digits and dashes, and "every" in minutes, a multiple of 15 from 15 to 1440.';

/** Reads `server/schedules.json`'s text strictly: at most 3, distinct names, `every` a multiple of 15 from 15 to 1,440. */
export function parseSchedules(text: string): ScheduleParse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: SCHEDULES_REASON };
  }
  if (!Array.isArray(parsed) || parsed.length > MAX_SCHEDULES) return { ok: false, reason: SCHEDULES_REASON };
  const schedules: Schedule[] = [];
  for (const entry of parsed as unknown[]) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return { ok: false, reason: SCHEDULES_REASON };
    const fields = entry as Record<string, unknown>;
    if (Object.keys(fields).sort().join(",") !== "every,name") return { ok: false, reason: SCHEDULES_REASON };
    const { name, every } = fields;
    if (typeof name !== "string" || !SCHEDULE_NAME_PATTERN.test(name)) return { ok: false, reason: SCHEDULES_REASON };
    if (!isScheduleMinutes(every)) return { ok: false, reason: SCHEDULES_REASON };
    if (schedules.some((s) => s.name === name)) return { ok: false, reason: SCHEDULES_REASON };
    schedules.push({ name, every });
  }
  return { ok: true, schedules };
}

function isScheduleMinutes(every: unknown): every is number {
  return (
    typeof every === "number" &&
    Number.isInteger(every) &&
    every >= SCHEDULE_TICK_MINUTES &&
    every <= MAX_SCHEDULE_MINUTES &&
    every % SCHEDULE_TICK_MINUTES === 0
  );
}

/** The 15-minute slot a time falls in (minutes since 1970 divided by 15, rounded down). */
export function slotOf(epochMs: number): number {
  return Math.floor(epochMs / (SCHEDULE_TICK_MINUTES * 60_000));
}

/**
 * The schedules due in a slot: one with `every` minutes runs in the slots that are a multiple of `every / 15` (hourly on
 * the hour, daily at midnight UTC). A schedule that breaks the rules (a stored item edited by hand) never runs.
 */
export function dueSchedules(schedules: readonly Schedule[], slot: number): Schedule[] {
  if (!Number.isInteger(slot) || slot < 0) return [];
  return schedules.slice(0, MAX_SCHEDULES).filter((s) => SCHEDULE_NAME_PATTERN.test(s.name) && isScheduleMinutes(s.every) && slot % (s.every / SCHEDULE_TICK_MINUTES) === 0);
}

/** How many runs a day an app's schedules can make at most (a test checks the brief's "~300"). */
export function maxRunsPerDay(schedules: readonly Schedule[]): number {
  return schedules.slice(0, MAX_SCHEDULES).reduce((sum, s) => sum + (isScheduleMinutes(s.every) ? MAX_SCHEDULE_MINUTES / s.every : 0), 0);
}

/** The Lambda function (and role, and log group) of an app's server code: `ssd-workshop-app-server-<lower-cased nickname>`. */
export const APP_SERVER_NAME_PREFIX = "ssd-workshop-app-server-";
const NICKNAME = /^[A-Za-z0-9-]{3,20}$/;
export function appServerName(nickname: string): string {
  if (!NICKNAME.test(nickname)) throw new Error("Not a nickname");
  return `${APP_SERVER_NAME_PREFIX}${nickname.toLowerCase()}`;
}
