import { describe, expect, it } from "vitest";
import {
  appServerName,
  dueSchedules,
  MAX_SCHEDULES,
  maxRunsPerDay,
  parseSchedules,
  SCHEDULE_TICK_MINUTES,
  SERVER_MEMORY_MB,
  SERVER_RESERVED_CONCURRENCY,
  SERVER_TIMEOUT_SECONDS,
  slotOf,
} from "./limits.js";

describe("ticket 3.32 criterion 3: schedules (at most 3 per app, at most every 15 minutes)", () => {
  it("keeps the approved limits", () => {
    expect([SERVER_TIMEOUT_SECONDS, SERVER_MEMORY_MB, SERVER_RESERVED_CONCURRENCY, MAX_SCHEDULES, SCHEDULE_TICK_MINUTES]).toEqual([10, 256, 2, 3, 15]);
  });

  it("WHEN a schedules file lists up to 3 schedules of 15 minutes or more (multiples of 15) THEN it is accepted", () => {
    expect(parseSchedules('[{"name":"refresh","every":15},{"name":"daily-mail","every":1440},{"name":"h","every":60}]')).toEqual({
      ok: true,
      schedules: [
        { name: "refresh", every: 15 },
        { name: "daily-mail", every: 1440 },
        { name: "h", every: 60 },
      ],
    });
    expect(parseSchedules("[]")).toEqual({ ok: true, schedules: [] });
  });

  it("WHEN a schedules file asks for more than 3, more often than every 15 minutes, or anything malformed THEN it is refused", () => {
    const four = JSON.stringify(["a", "b", "c", "d"].map((name) => ({ name, every: 60 })));
    for (const text of [
      four,
      '[{"name":"fast","every":5}]',
      '[{"name":"fast","every":14}]',
      '[{"name":"odd","every":20}]',
      '[{"name":"zero","every":0}]',
      '[{"name":"neg","every":-15}]',
      '[{"name":"frac","every":15.5}]',
      '[{"name":"long","every":2880}]',
      '[{"name":"str","every":"15"}]',
      '[{"name":"Caps","every":15}]',
      '[{"name":"x","every":15,"cron":"* * * * *"}]',
      '[{"name":"x","every":15},{"name":"x","every":30}]',
      '{"name":"x","every":15}',
      "not json",
      "[null]",
    ]) {
      expect(parseSchedules(text).ok, text).toBe(false);
    }
  });

  it("WHEN the tick runs every 15 minutes for a day THEN each schedule runs at most once per its period and an app at most ~300 times", () => {
    const schedules = [
      { name: "a", every: 15 },
      { name: "b", every: 60 },
      { name: "c", every: 1440 },
    ];
    const start = slotOf(Date.UTC(2026, 11, 3));
    const runs: Record<string, number> = { a: 0, b: 0, c: 0 };
    for (let slot = start; slot < start + 96; slot++) for (const s of dueSchedules(schedules, slot)) runs[s.name] = (runs[s.name] ?? 0) + 1;
    expect(runs).toEqual({ a: 96, b: 24, c: 1 });
    expect(maxRunsPerDay(schedules)).toBe(121);
    expect(maxRunsPerDay(schedules.map((s) => ({ ...s, every: 15 })))).toBe(288);
  });

  it("WHEN a stored schedule breaks the rules (edited by hand) or there are more than 3 THEN the extra or broken ones never run", () => {
    const slot = slotOf(Date.UTC(2026, 11, 3));
    expect(dueSchedules([{ name: "x", every: 1 }], slot)).toEqual([]);
    expect(dueSchedules([{ name: "x", every: 5 }], slot)).toEqual([]);
    const many = ["a", "b", "c", "d"].map((name) => ({ name, every: 15 }));
    expect(dueSchedules(many, slot).map((s) => s.name)).toEqual(["a", "b", "c"]);
    expect(dueSchedules(many, -1)).toEqual([]);
  });

  it("slots are 15-minute steps of UTC time", () => {
    expect(slotOf(Date.UTC(2026, 11, 3, 0, 14, 59)) - slotOf(Date.UTC(2026, 11, 3, 0, 0))).toBe(0);
    expect(slotOf(Date.UTC(2026, 11, 3, 0, 15)) - slotOf(Date.UTC(2026, 11, 3, 0, 0))).toBe(1);
  });
});

describe("app server names", () => {
  it("is ssd-workshop-app-server-<lower-cased nickname>, and refuses anything else", () => {
    expect(appServerName("Ada-42")).toBe("ssd-workshop-app-server-ada-42");
    for (const bad of ["ab", "a/b", "../x", "a b", "x".repeat(21), ""]) expect(() => appServerName(bad), bad).toThrow();
  });
});
