/**
 * Ticket 3.33: the per-app running-cost meter and cap (phase-3d.md, answer 2: $1 per app per day, $15 per day for all
 * apps; at the cap the app's server code, schedules and AI pause until midnight UTC, the page keeps working).
 *
 * Every running cost of an app adds to one figure per app and UTC day, and to one figure for all apps:
 *
 *   AI (ticket 3.21)        reserved before the call, settled to its tokens after (../app-ai/store.ts, same items)
 *   server code (3.32)      reserved for the worst case before the call, settled to the measured time after (router)
 *   schedules (3.32)        the worst case (10 s), charged before each run (no settlement: an `Event` call has no time)
 *   data and media writes   added after the write, estimated from the bytes (never refused at the cap)
 *   sending (3.34)          `emailCost`, through the same `add` (hook for ticket 3.34)
 *
 * Pure prices and rules here; the table side is ./store.ts. Every figure is in US dollars rounded to 1e-8 (the index the
 * dashboard reads projects `costUsd`, and DynamoDB adds decimals exactly).
 */
import { SERVER_MEMORY_MB, SERVER_TIMEOUT_SECONDS } from "../app-server/limits.js";
import { errorName } from "../sign-in/code-request.js";
import type { WorkshopSettings } from "../workshop/settings.js";

/** DynamoDB bills a write inside TransactWriteItems 2 write units per KB (the data and media APIs write only that way). */
export const TRANSACTION_WRITE_UNITS_PER_KB = 2;
/** AWS Lambda on arm64 in eu-central-1 (first tier): per GB-second of billed duration. */
export const LAMBDA_ARM_USD_PER_GB_SECOND = 0.0000133334;
/** AWS Lambda: per request ($0.20 per million). */
export const LAMBDA_USD_PER_REQUEST = 0.0000002;
/** DynamoDB on-demand in eu-central-1: per write unit of 1 KB ($0.7625 per million since the November 2024 price cut). */
export const DYNAMODB_USD_PER_WRITE_UNIT = 0.0000007625;
/** S3 Standard in eu-central-1: per PUT ($0.0054 per 1,000). */
export const S3_USD_PER_PUT = 0.0000054;
/** S3 Standard in eu-central-1: per GB stored for a month. */
export const S3_USD_PER_GB_MONTH = 0.0245;
/** Amazon SES: per email sent to one recipient ($0.10 per 1,000). For ticket 3.34. */
export const SES_USD_PER_EMAIL = 0.0001;

/** The router (`ssd-workshop-api-app-servers`): 256 MB arm64, 15 s timeout (infra/lib/api-stack.ts). */
export const ROUTER_MEMORY_MB = 256;
export const ROUTER_TIMEOUT_SECONDS = 15;
/** The table writes (of at most 1 KB, each in a transaction) an upload makes besides its own counters (reserve and finish the record, the totals item). */
export const MEDIA_RECORD_WRITE_UNITS = 3;

export const roundUsd = (usd: number): number => Math.round(usd * 1e8) / 1e8;
const GB = 1024 * 1024 * 1024;
const lambdaCost = (ms: number, memoryMb: number): number => (Math.max(0, Math.ceil(ms)) / 1000) * (memoryMb / 1024) * LAMBDA_ARM_USD_PER_GB_SECOND;

/**
 * One call of an app's server code through the router: the router's own time (`routerMs`, from the request's start to
 * the end of the call) and the app's function's time (`appMs`, the call's wall time, which is at least what Lambda bills
 * it, init included), each at 256 MB arm64, plus two requests.
 */
export function serverCallCost(routerMs: number, appMs: number): number {
  return roundUsd(lambdaCost(routerMs, ROUTER_MEMORY_MB) + lambdaCost(appMs, SERVER_MEMORY_MB) + 2 * LAMBDA_USD_PER_REQUEST);
}

/**
 * Reserved before a server call: the router's whole timeout and the function's whole timeout ($0.00008373). Whatever
 * happens after the reservation (the call is cut off, the settlement fails or the router times out), the figure never
 * holds less than the call cost.
 */
export const SERVER_CALL_RESERVATION_USD = serverCallCost(ROUTER_TIMEOUT_SECONDS * 1000, SERVER_TIMEOUT_SECONDS * 1000);

/**
 * One scheduled run, charged before it starts and never settled (an `Event` call returns before the code runs): the
 * function's whole timeout and one request ($0.00003353). The tick's own time is shared by every app and not counted.
 */
export const SCHEDULED_RUN_USD = roundUsd(lambdaCost(SERVER_TIMEOUT_SECONDS * 1000, SERVER_MEMORY_MB) + LAMBDA_USD_PER_REQUEST);

/**
 * A data write of `billedBytes` (whole KB, as ../app-data/data.ts `writeCost` counts them). The data API writes through
 * TransactWriteItems, so each KB is 2 write units (try 2).
 */
export function dataWriteCost(billedBytes: number): number {
  return roundUsd(Math.max(1, Math.ceil(billedBytes / 1024)) * TRANSACTION_WRITE_UNITS_PER_KB * DYNAMODB_USD_PER_WRITE_UNIT);
}

/**
 * A stored photo or recording of `bytes`: one S3 PUT, a month of S3 storage (an estimate: a file kept a month, which
 * the workshop does not reach) and the record's table writes.
 */
export function mediaUploadCost(bytes: number): number {
  return roundUsd(S3_USD_PER_PUT + (Math.max(0, bytes) / GB) * S3_USD_PER_GB_MONTH + MEDIA_RECORD_WRITE_UNITS * TRANSACTION_WRITE_UNITS_PER_KB * DYNAMODB_USD_PER_WRITE_UNIT);
}

/** Ticket 3.34's hook: an email to `recipients` people through SES. */
export function emailCost(recipients: number): number {
  return roundUsd(Math.max(1, Math.floor(recipients)) * SES_USD_PER_EMAIL);
}

/** UTC day of a time, YYYY-MM-DD: the figures start again at midnight UTC. */
export const utcDay = (time: Date): string => time.toISOString().slice(0, 10);

/** The two caps, from the admin's settings (absent or malformed values read as $1 and $15). */
export interface AppCostCaps {
  appUsd: number;
  allAppsUsd: number;
}
export const capsOf = (settings: Pick<WorkshopSettings, "appDailyCapUsd" | "allAppsDailyCapUsd">): AppCostCaps => ({
  appUsd: settings.appDailyCapUsd,
  allAppsUsd: settings.allAppsDailyCapUsd,
});

/** Which cap stops a call: the app's or all apps' (the gate adds `busy` for lost races, see `Reservation`). */
export type CapRefusal = "app-limit" | "workshop-limit";

/** What the table does (./store.ts; a fake in tests). */
export interface AppCostStore {
  /** The caps now (a consistent read of the settings). */
  caps(): Promise<AppCostCaps>;
  /**
   * In one transaction, adds `usd` to the app's and all apps' figure for `day`, each only while it is under its cap
   * (a figure not there yet is 0). `conflict`: a lost race (TransactionConflict); try again.
   */
  reserve(nickname: string, day: string, usd: number, caps: AppCostCaps): Promise<"reserved" | CapRefusal | "conflict">;
  /** Adds `usd` (negative gives back) to both figures for `day`, without a condition. */
  add(nickname: string, day: string, usd: number): Promise<void>;
}

/** A reservation: the day it counts on and how much; or why there is none. */
export type Reservation = { ok: true; day: string; usd: number } | { ok: false; reason: CapRefusal | "busy" };

/**
 * The cap check that server code and schedules go through (3.32's `RunGate` hook): reserve before anything runs,
 * settle after. A refused reservation adds nothing, so a capped call never costs.
 */
export interface RunGate {
  reserve(nickname: string, usd: number): Promise<Reservation>;
  /** Corrects a reservation to what the call cost (best effort: a failure leaves the reservation counted, never less). */
  settle(nickname: string, reservation: { day: string; usd: number }, costUsd: number): Promise<void>;
}

/** Lost races on the figures are tried again this many times in all (as the AI tasks). */
export const RESERVE_ATTEMPTS = 4;

export class CostGate implements RunGate {
  constructor(
    private readonly store: AppCostStore,
    private readonly now: () => Date,
    /** Waits before another try after a lost race (20 to 80 ms; tests pass no wait). */
    private readonly pause: () => Promise<void>,
    /** Called with the error's name when a settlement fails (logged by name only). */
    private readonly onError: (name: string) => void = () => {},
  ) {}

  async reserve(nickname: string, usd: number): Promise<Reservation> {
    const caps = await this.store.caps();
    // A cap of 0 stops everything (the transaction's condition lets the first call of a day through).
    if (!(caps.appUsd > 0)) return { ok: false, reason: "app-limit" };
    if (!(caps.allAppsUsd > 0)) return { ok: false, reason: "workshop-limit" };
    const cost = roundUsd(usd);
    for (let attempt = 0; attempt < RESERVE_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await this.pause();
      const day = utcDay(this.now());
      const result = await this.store.reserve(nickname, day, cost, caps);
      if (result === "reserved") return { ok: true, day, usd: cost };
      if (result !== "conflict") return { ok: false, reason: result };
    }
    return { ok: false, reason: "busy" };
  }

  async settle(nickname: string, reservation: { day: string; usd: number }, costUsd: number): Promise<void> {
    const delta = roundUsd(costUsd - reservation.usd);
    if (delta === 0) return;
    try {
      await this.store.add(nickname, reservation.day, delta);
    } catch (error) {
      this.onError(errorName(error));
    }
  }
}

/** Adds a cost that is never refused (data and media writes, already capped by their daily byte budgets). Never throws. */
export interface CostMeter {
  add(nickname: string, usd: number): Promise<void>;
}

export class QuietCostMeter implements CostMeter {
  constructor(
    private readonly store: Pick<AppCostStore, "add">,
    private readonly now: () => Date,
    private readonly onError: (name: string) => void = () => {},
  ) {}

  async add(nickname: string, usd: number): Promise<void> {
    const cost = roundUsd(usd);
    if (!(cost > 0)) return;
    try {
      await this.store.add(nickname, utcDay(this.now()), cost);
    } catch (error) {
      this.onError(errorName(error));
    }
  }
}

/** A meter that counts nothing (the local eval's router, tests that do not look at costs). */
export const NO_COST_METER: CostMeter = { add: () => Promise.resolve() };

/** Waits a random 20 to 80 ms before another try after a lost race (the data API's pause, ../app-data/data.ts). */
export function pauseBeforeCostRetry(random: () => number = Math.random): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20 + Math.min(60, Math.floor(random() * 61))));
}
