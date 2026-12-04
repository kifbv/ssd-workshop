// Ticket 3.33: the meter's prices and the gate's rules (reserve before, settle after, never counting a refused call).
import { describe, expect, it } from "vitest";
import { APP_SERVER_LIMITS } from "../../../infra/lib/config.js";
import { APP_SERVERS_ROUTER_TIMEOUT_SECONDS } from "../../../infra/lib/api-stack.js";
import { FakeAppCostStore } from "./fakes.js";
import {
  CostGate,
  dataWriteCost,
  emailCost,
  mediaUploadCost,
  QuietCostMeter,
  RESERVE_ATTEMPTS,
  ROUTER_MEMORY_MB,
  ROUTER_TIMEOUT_SECONDS,
  SCHEDULED_RUN_USD,
  SERVER_CALL_RESERVATION_USD,
  serverCallCost,
  TRANSACTION_WRITE_UNITS_PER_KB,
  utcDay,
} from "./meter.js";

const NOW = new Date("2026-12-04T23:59:59.000Z");

describe("ticket 3.33: what each running cost adds", () => {
  it("prices server code at the router's and the function's 256 MB arm64 time, the worst case reserved from both timeouts", () => {
    expect(ROUTER_TIMEOUT_SECONDS).toBe(APP_SERVERS_ROUTER_TIMEOUT_SECONDS);
    expect(ROUTER_MEMORY_MB).toBe(256);
    expect(APP_SERVER_LIMITS).toMatchObject({ timeoutSeconds: 10, memoryMb: 256 });
    // 25 s x 0.25 GB x $0.0000133334 + 2 x $0.0000002
    expect(SERVER_CALL_RESERVATION_USD).toBe(0.00008373);
    expect(serverCallCost(0, 0)).toBe(0.0000004);
    expect(serverCallCost(-5, -5)).toBe(0.0000004);
    // Try 2: a whole day of the function busy at its 2 calls at once, the router waiting on each: about $1.15, above the
    // $1 cap, which stops it (the reservation refuses once the figure reaches $1).
    const wholeDay = serverCallCost(2 * 86_400_000, 2 * 86_400_000);
    expect(wholeDay).toBeGreaterThan(1.1);
    expect(wholeDay).toBeLessThan(1.2);
    // 288 scheduled runs a day (3 schedules every 15 minutes): about $0.01.
    expect(288 * SCHEDULED_RUN_USD).toBeLessThan(0.01);
  });

  it("estimates data writes at DynamoDB's write units, uploads at one PUT, a month of storage and the record's writes, and emails at SES's price", () => {
    // Try 2: the data and media APIs write through TransactWriteItems, which DynamoDB bills 2 write units per KB.
    expect(TRANSACTION_WRITE_UNITS_PER_KB).toBe(2);
    expect(dataWriteCost(2048)).toBe(0.00000305);
    expect(dataWriteCost(0)).toBe(0.00000153);
    // The data API's 50 MB a day: about $0.08.
    expect(dataWriteCost(50 * 1024 * 1024)).toBeGreaterThan(0.07);
    expect(dataWriteCost(50 * 1024 * 1024)).toBeLessThan(0.08);
    // One PUT, 4 MB for a month, 3 transactional record writes (6 units).
    expect(mediaUploadCost(4 * 1024 * 1024)).toBe(0.00010568);
    expect(emailCost(10)).toBe(0.001);
    expect(emailCost(0)).toBe(0.0001);
  });
});

describe("ticket 3.33: the gate", () => {
  const setup = () => {
    const store = new FakeAppCostStore();
    let now = NOW;
    let pauses = 0;
    const errors: string[] = [];
    const gate = new CostGate(store, () => now, async () => void (pauses += 1), (name) => errors.push(name));
    return { store, gate, errors, pauses: () => pauses, setNow: (d: Date) => (now = d) };
  };

  it("reserves on the UTC day of the call; at the app's cap it refuses and adds nothing", async () => {
    const { store, gate } = setup();
    expect(await gate.reserve("Ada", 0.4)).toEqual({ ok: true, day: "2026-12-04", usd: 0.4 });
    expect(await gate.reserve("ada", 0.7)).toEqual({ ok: true, day: "2026-12-04", usd: 0.7 });
    // At or over $1: refused, the figure unchanged (a call passes a cap by at most itself).
    expect(await gate.reserve("ada", 0.1)).toEqual({ ok: false, reason: "app-limit" });
    expect(store.figure("ada", "2026-12-04")).toBe(1.1);
    expect(store.totals.get("2026-12-04")).toBe(1.1);
    expect(utcDay(NOW)).toBe("2026-12-04");
  });

  it("refuses everything when a cap is 0, and retries a lost race, answering busy after RESERVE_ATTEMPTS", async () => {
    const zero = setup();
    zero.store.caps_ = { appUsd: 0, allAppsUsd: 15 };
    expect(await zero.gate.reserve("ada", 0.01)).toEqual({ ok: false, reason: "app-limit" });
    zero.store.caps_ = { appUsd: 1, allAppsUsd: 0 };
    expect(await zero.gate.reserve("ada", 0.01)).toEqual({ ok: false, reason: "workshop-limit" });
    expect(zero.store.apps.size).toBe(0);
    const racing = setup();
    racing.store.conflicts = RESERVE_ATTEMPTS - 1;
    expect((await racing.gate.reserve("ada", 0.01)).ok).toBe(true);
    expect(racing.pauses()).toBe(RESERVE_ATTEMPTS - 1);
    racing.store.conflicts = RESERVE_ATTEMPTS;
    expect(await racing.gate.reserve("ada", 0.01)).toEqual({ ok: false, reason: "busy" });
  });

  it("try 2: a burst of parallel reservations passes each cap by at most one reservation", async () => {
    // The app's cap: 50 parallel reservations of $0.03 against $1 (34 would reach it).
    const app = setup();
    const results = await Promise.all(Array.from({ length: 50 }, () => app.gate.reserve("ada", 0.03)));
    const passed = results.filter((r) => r.ok).length;
    expect(passed).toBe(34);
    expect(app.store.figure("ada", "2026-12-04")).toBeGreaterThanOrEqual(1);
    expect(app.store.figure("ada", "2026-12-04")).toBeLessThan(1 + 0.03 + 1e-9);
    expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.reason === "app-limit")).toBe(true);
    // The workshop's cap: 30 apps in parallel, $0.4 each, against $5.
    const all = setup();
    all.store.caps_ = { appUsd: 1, allAppsUsd: 5 };
    const many = await Promise.all(Array.from({ length: 30 }, (_, i) => all.gate.reserve(`app-${i}`, 0.4)));
    expect(many.filter((r) => r.ok)).toHaveLength(13);
    expect(all.store.totals.get("2026-12-04")).toBeLessThan(5 + 0.4 + 1e-9);
    expect(many.filter((r) => !r.ok).every((r) => !r.ok && r.reason === "workshop-limit")).toBe(true);
  });

  it("settles to the cost on the reservation's day (even after midnight); a failed settlement leaves the reservation and is reported by name", async () => {
    const { store, gate, errors, setNow } = setup();
    const reserved = await gate.reserve("ada", 0.0001);
    if (!reserved.ok) throw new Error("not reserved");
    setNow(new Date("2026-12-05T00:00:05.000Z"));
    await gate.settle("ada", reserved, 0.00002);
    expect(store.figure("ada", "2026-12-04")).toBe(0.00002);
    expect(store.figure("ada", "2026-12-05")).toBe(0);
    store.addFailure = Object.assign(new Error("x"), { name: "InternalServerError" });
    await gate.settle("ada", reserved, 0);
    expect(store.figure("ada", "2026-12-04")).toBe(0.00002);
    expect(errors).toEqual(["InternalServerError"]);
  });

  it("the storage meter adds without refusing and never throws", async () => {
    const store = new FakeAppCostStore();
    const errors: string[] = [];
    const meter = new QuietCostMeter(store, () => NOW, (name) => errors.push(name));
    store.apps.set("ada 2026-12-04", 5);
    await meter.add("Ada", 0.001);
    expect(store.figure("ada", "2026-12-04")).toBe(5.001);
    await meter.add("ada", 0);
    store.addFailure = Object.assign(new Error("x"), { name: "ThrottlingException" });
    await expect(meter.add("ada", 0.001)).resolves.toBeUndefined();
    expect(errors).toEqual(["ThrottlingException"]);
  });
});
