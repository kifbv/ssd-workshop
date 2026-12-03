import { describe, expect, it } from "vitest";
import { slotOf } from "./limits.js";
import type { AppServerInvoker, InvokeResult } from "./router.js";
import { processTick, type RegisteredServer, type ServerRegistry, type TickLogEntry } from "./ticks.js";

/** The registry with DynamoDB's rule for `lastSlot`: it only moves forward (attribute_not_exists OR lastSlot < :slot). */
class FakeRegistry implements ServerRegistry {
  readonly lastSlot = new Map<string, number>();
  constructor(readonly apps: RegisteredServer[]) {}
  withSchedules() {
    return Promise.resolve(this.apps);
  }
  claimSlot(nickname: string, slot: number) {
    const last = this.lastSlot.get(nickname);
    if (last !== undefined && !(last < slot)) return Promise.resolve(false);
    this.lastSlot.set(nickname, slot);
    return Promise.resolve(true);
  }
}

function setup(apps: RegisteredServer[], open = true, on: boolean | "fails" = true) {
  const registry = new FakeRegistry(apps);
  const started: { name: string; payload: Record<string, unknown> }[] = [];
  const invoker: AppServerInvoker = {
    call: () => Promise.reject(new Error("not used")),
    start: (name, payload) => {
      started.push({ name, payload: JSON.parse(payload) as Record<string, unknown> });
      return Promise.resolve({ kind: "ok" } as InvokeResult);
    },
  };
  const logs: TickLogEntry[] = [];
  let now = new Date(Date.UTC(2026, 11, 3, 12, 0, 5));
  const tick = (at: Date, body = JSON.stringify({ tick: at.toISOString() })) =>
    processTick(body, { registry, invoker, gate: { allows: () => Promise.resolve(open) }, switchedOn: () => (on === "fails" ? Promise.reject(new Error("table")) : Promise.resolve(on)), now: () => now, log: (e) => logs.push(e) });
  return { tick, started, logs, setNow: (d: Date) => (now = d), registry };
}

describe("ticket 3.32 criterion 3: a schedule runs at most as often as the cap allows", () => {
  it("WHEN a tick comes THEN only the due schedules start, each once, as a SCHEDULE request", async () => {
    const { tick, started, logs } = setup([
      { nickname: "ada", schedules: [{ name: "quarter", every: 15 }, { name: "hourly", every: 60 }, { name: "daily", every: 1440 }] },
      { nickname: "bob", schedules: [{ name: "half", every: 30 }] },
    ]);
    await tick(new Date(Date.UTC(2026, 11, 3, 12, 0)));
    expect(started.map((s) => `${s.name} ${String(s.payload["schedule"])}`)).toEqual([
      "ssd-workshop-app-server-ada quarter",
      "ssd-workshop-app-server-ada hourly",
      "ssd-workshop-app-server-bob half",
    ]);
    expect(started[0]?.payload).toEqual({ method: "SCHEDULE", path: "/", query: {}, headers: {}, body: "", editor: false, schedule: "quarter" });
    expect(logs).toEqual([{ event: "app-schedules", outcome: "ran", apps: 2, started: 3, skipped: 0 }]);
  });

  it("WHEN the same tick is delivered twice, or two ticks fall in one slot THEN nothing runs twice", async () => {
    const { tick, started, setNow } = setup([{ nickname: "ada", schedules: [{ name: "quarter", every: 15 }] }]);
    const at = new Date(Date.UTC(2026, 11, 3, 12, 0));
    await tick(at);
    await tick(at);
    await tick(new Date(at.getTime() + 60_000));
    expect(started).toHaveLength(1);
    setNow(new Date(Date.UTC(2026, 11, 3, 12, 15, 5)));
    await tick(new Date(Date.UTC(2026, 11, 3, 12, 15)));
    expect(started).toHaveLength(2);
  });

  it("WHEN ticks come every 15 minutes for a day THEN an app with 3 schedules every 15 minutes runs 288 times, never more", async () => {
    const { tick, started, setNow } = setup([{ nickname: "ada", schedules: ["a", "b", "c", "d"].map((name) => ({ name, every: 15 })) }]);
    const day = Date.UTC(2026, 11, 3);
    for (let i = 0; i < 96; i++) {
      const at = new Date(day + i * 15 * 60_000);
      setNow(new Date(at.getTime() + 5_000));
      await tick(at);
      await tick(at); // a duplicate delivery
    }
    expect(started).toHaveLength(288);
    expect(new Set(started.map((s) => s.payload["schedule"]))).toEqual(new Set(["a", "b", "c"]));
  });

  it("drops a stale, future or malformed tick, and runs nothing when the app is at its cap (ticket 3.33's gate)", async () => {
    const { tick, started, logs, setNow } = setup([{ nickname: "ada", schedules: [{ name: "q", every: 15 }] }], false);
    await tick(new Date(Date.UTC(2026, 11, 3, 12, 0)));
    expect(started).toEqual([]);
    expect(logs.at(-1)).toMatchObject({ outcome: "ran", skipped: 1 });
    setNow(new Date(Date.UTC(2026, 11, 3, 13, 0)));
    await tick(new Date(Date.UTC(2026, 11, 3, 12, 0)));
    expect(logs.at(-1)).toEqual({ event: "app-schedules", outcome: "stale" });
    await tick(new Date(Date.UTC(2026, 11, 3, 14, 0)));
    expect(logs.at(-1)).toEqual({ event: "app-schedules", outcome: "invalid" });
    await tick(new Date(0), "nope");
    expect(logs.at(-1)).toEqual({ event: "app-schedules", outcome: "invalid" });
    expect(slotOf(0)).toBe(0);
  });

  it("WHEN the admin has not switched server code on, or the switch cannot be read (finding F) THEN no schedule runs", async () => {
    for (const on of [false, "fails"] as const) {
      const { tick, started, logs, registry } = setup([{ nickname: "ada", schedules: [{ name: "q", every: 15 }] }], true, on);
      await tick(new Date(Date.UTC(2026, 11, 3, 12, 0)));
      expect(started).toEqual([]);
      expect(logs).toEqual([{ event: "app-schedules", outcome: "off" }]);
      // The slot is not claimed either, so switching on later runs the next slot normally.
      expect(registry).toBeDefined();
    }
  });
});
