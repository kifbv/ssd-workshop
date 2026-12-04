/**
 * Ticket 3.32: the schedule tick. EventBridge Scheduler sends `{"tick": "<scheduled time>"}` every 15 minutes to the
 * `ssd-workshop-app-schedules` queue (a schedule cannot invoke a Lambda under the boundary, .claude/rules/infra.md);
 * this function lists the apps with server code (`APPSERVERS`), and for each schedule due in the tick's 15-minute slot
 * starts the app's function without waiting (`Event`; the deployer sets its retries to 0).
 *
 * At most as often as the cap allows (criterion 3): only `dueSchedules` of the stored, checked schedules run (at most 3
 * per app, every 15 minutes at most), and each app's slot is claimed first with one conditional write (`lastSlot` only
 * moves forward), so a tick delivered twice, a late tick or two ticks at once never run a slot twice. A tick older than
 * one slot is dropped. Ticket 3.33's running-cost cap is `gate`: after the slot is claimed, each due run reserves its worst
 * case (SCHEDULED_RUN_USD, never settled: an `Event` call has no measured time) and is skipped when a cap is reached;
 * a run Lambda did not start gives its reservation back.
 *
 * Logs: counts and an outcome only.
 */
import { errorName } from "../sign-in/code-request.js";
import { dueSchedules, SCHEDULE_TICK_MINUTES, slotOf, type Schedule } from "./limits.js";
import { SCHEDULED_RUN_USD, type Reservation, type RunGate } from "../app-cost/meter.js";
import { scheduledRequest, type AppServerInvoker } from "./router.js";
import { appServerName } from "./limits.js";

/** An app with server code as the tick sees it. */
export interface RegisteredServer {
  nickname: string;
  schedules: Schedule[];
}

export interface ServerRegistry {
  /** Every app with server code and schedules. */
  withSchedules(): Promise<RegisteredServer[]>;
  /** Moves the app's `lastSlot` to `slot` only when it is lower (or missing); false when another run already took it. */
  claimSlot(nickname: string, slot: number): Promise<boolean>;
}

export interface TickLogEntry {
  event: "app-schedules";
  outcome: "ran" | "stale" | "invalid" | "off" | "error";
  apps?: number;
  started?: number;
  skipped?: number;
  /** Ticket 3.33: due runs skipped because the app's or all apps' running-cost cap is reached. */
  capped?: number;
  error?: string;
}

export interface TickDeps {
  registry: ServerRegistry;
  invoker: AppServerInvoker;
  gate: RunGate;
  /** Ticket 3.32 try 2: the admin's switch "Apps may run server code" is on and the workshop is not stopped. */
  switchedOn: () => Promise<boolean>;
  now: () => Date;
  log: (entry: TickLogEntry) => void;
}

/** The tick's time: the scheduled time it carries, else now. */
export function tickTime(body: string | undefined, now: Date): number | undefined {
  if (typeof body !== "string") return undefined;
  try {
    const parsed = JSON.parse(body) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const tick = (parsed as Record<string, unknown>)["tick"];
    if (typeof tick !== "string") return undefined;
    const time = Date.parse(tick);
    return Number.isFinite(time) && time <= now.getTime() + 60_000 ? time : undefined;
  } catch {
    return undefined;
  }
}

export async function processTick(body: string | undefined, deps: TickDeps): Promise<void> {
  const now = deps.now();
  const time = tickTime(body, now);
  if (time === undefined) {
    deps.log({ event: "app-schedules", outcome: "invalid" });
    return;
  }
  // A tick delivered more than one slot late is dropped: the next one comes within 15 minutes.
  if (now.getTime() - time > SCHEDULE_TICK_MINUTES * 60_000) {
    deps.log({ event: "app-schedules", outcome: "stale" });
    return;
  }
  // Ticket 3.32 try 2: no schedule runs until the admin switches server code on (a failed read is "off" too).
  if (!(await deps.switchedOn().catch(() => false))) {
    deps.log({ event: "app-schedules", outcome: "off" });
    return;
  }
  const slot = slotOf(time + 30_000); // a tick sent a little before the quarter hour still counts for it
  let started = 0;
  let skipped = 0;
  let capped = 0;
  /** Try 2: the name of the first error a reservation threw (the run is skipped, the others go on). */
  let reserveError: string | undefined;
  try {
    const apps = await deps.registry.withSchedules();
    for (const app of apps) {
      const due = dueSchedules(app.schedules, slot);
      if (due.length === 0) continue;
      if (!(await deps.registry.claimSlot(app.nickname, slot))) {
        skipped += due.length;
        continue;
      }
      for (const schedule of due) {
        // Ticket 3.33: each run's worst case is counted before it starts; at a cap nothing starts and nothing is added.
        let reserved: Reservation;
        try {
          reserved = await deps.gate.reserve(app.nickname, SCHEDULED_RUN_USD);
        } catch (error) {
          // Try 2: a failed reservation (a table error, not a lost race) skips this run only; nothing was counted or started.
          skipped += 1;
          reserveError ??= errorName(error);
          continue;
        }
        if (!reserved.ok) {
          capped += 1;
          continue;
        }
        const result = await deps.invoker.start(appServerName(app.nickname), scheduledRequest(schedule.name));
        if (result.kind === "ok") started += 1;
        else {
          skipped += 1;
          // Not started by Lambda (no function, throttled, failed to queue): nothing runs, the reservation goes back.
          await deps.gate.settle(app.nickname, reserved, 0);
        }
      }
    }
    deps.log({ event: "app-schedules", outcome: "ran", apps: apps.length, started, skipped, capped, ...(reserveError === undefined ? {} : { error: reserveError }) });
  } catch (error) {
    // Nothing to retry: the next tick comes within 15 minutes, and a slot already claimed never runs twice.
    deps.log({ event: "app-schedules", outcome: "error", started, skipped, capped, error: errorName(error) });
  }
}
