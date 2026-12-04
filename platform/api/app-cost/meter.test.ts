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
    // A whole day of the function busy at its 2 calls at once: about $0.58, under the $1 cap.
    expect(serverCallCost(0, 2 * 86_400_000)).toBeLessThan(0.6);
    // 288 scheduled runs a day (3 schedules every 15 minutes): about $0.01.
    expect(288 * SCHEDULED_RUN_USD).toBeLessThan(0.01);
  });

  it("estimates data writes at DynamoDB's write units, uploads at one PUT, a month of storage and the record's writes, and emails at SES's price", () => {
    expect(dataWriteCost(2048)).toBe(0.00000153);
    expect(dataWriteCost(0)).toBe(0.00000076);
    // The data API's 50 MB a day: about $0.04.
    expect(dataWriteCost(50 * 1024 * 1024)).toBeLessThan(0.05);
    expect(mediaUploadCost(4 * 1024 * 1024)).toBe(0.00010339);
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
