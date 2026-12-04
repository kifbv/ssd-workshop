// Ticket 3.21: the AI tasks' budget arithmetic.
import { describe, expect, it } from "vitest";
import { MODELS } from "../settings.js";
import { MAX_TRANSCRIBE_SECONDS, modelCost, spentBudget, spentToday, transcribeCost, utcDay, WRITER_AI_DAILY_BUDGET_USD } from "./budget.js";

const CAPS = { appUsd: 1, allAppsUsd: 10 };

describe("budget", () => {
  it("prices Haiku 4.5 on its EU profile at $1.10 in and $5.50 out per million tokens", () => {
    expect(MODELS.appAi.modelId).toBe("eu.anthropic.claude-haiku-4-5-20251001-v1:0");
    expect(modelCost(1_000_000, 0)).toBe(1.1);
    expect(modelCost(0, 1_000_000)).toBe(5.5);
    expect(modelCost(-5, -5)).toBe(0);
  });

  it("prices Transcribe at $0.024 a minute, per second, at least 15 s, up to 305 s", () => {
    expect(transcribeCost(0)).toBe(0.006);
    expect(transcribeCost(60)).toBe(0.024);
    expect(transcribeCost(60.2)).toBeCloseTo((61 * 0.024) / 60, 10);
    expect(MAX_TRANSCRIBE_SECONDS).toBe(305);
  });

  it("counts a counter of today, 0 for an earlier day, the whole budget for a later day or a broken value", () => {
    expect(spentToday({ day: "2026-11-27", usd: 0.4 }, "2026-11-27", 1)).toBe(0.4);
    expect(spentToday({ day: "2026-11-26", usd: 9 }, "2026-11-27", 1)).toBe(0);
    expect(spentToday({ day: undefined, usd: 0 }, "2026-11-27", 1)).toBe(0);
    expect(spentToday({ day: "2026-11-28", usd: 0 }, "2026-11-27", 1)).toBe(1);
    expect(spentToday({ day: "2026-11-27", usd: -1 }, "2026-11-27", 1)).toBe(1);
  });

  it("ticket 3.33: reads the app's and all apps' caps from the settings; a cap of 0 stops every call", () => {
    const today = "2026-11-27";
    const none = { day: undefined, usd: 0 };
    expect(spentBudget({ app: none, writer: none, all: none }, today, { appUsd: 0, allAppsUsd: 15 })).toBe("app-budget");
    expect(spentBudget({ app: none, writer: none, all: none }, today, { appUsd: 1, allAppsUsd: 0 })).toBe("workshop-budget");
    expect(spentBudget({ app: { day: today, usd: 1.5 }, writer: none, all: none }, today, { appUsd: 2, allAppsUsd: 15 })).toBeUndefined();
    expect(spentBudget({ app: { day: today, usd: 2 }, writer: none, all: none }, today, { appUsd: 2, allAppsUsd: 15 })).toBe("app-budget");
  });

  it("names the app's budget first, then the writer's, then the workshop's", () => {
    const today = utcDay(new Date("2026-11-27T23:59:59Z"));
    expect(today).toBe("2026-11-27");
    const room = { day: today, usd: 0.99 };
    expect(WRITER_AI_DAILY_BUDGET_USD).toBe(1);
    expect(spentBudget({ app: { day: today, usd: 1 }, writer: { day: today, usd: 1 }, all: { day: today, usd: 10 } }, today, CAPS)).toBe("app-budget");
    expect(spentBudget({ app: room, writer: { day: today, usd: 1 }, all: { day: today, usd: 10 } }, today, CAPS)).toBe("writer-budget");
    expect(spentBudget({ app: room, writer: room, all: { day: today, usd: 10 } }, today, CAPS)).toBe("workshop-budget");
    expect(spentBudget({ app: room, writer: room, all: { day: today, usd: 9.99 } }, today, CAPS)).toBeUndefined();
    // A broken or later-day writer counter is spent (fails closed); yesterday's starts again at 0.
    expect(spentBudget({ app: room, writer: { day: today, usd: Number.NaN }, all: room }, today, CAPS)).toBe("writer-budget");
    expect(spentBudget({ app: room, writer: { day: "2026-11-28", usd: 0 }, all: room }, today, CAPS)).toBe("writer-budget");
    expect(spentBudget({ app: room, writer: { day: "2026-11-26", usd: 5 }, all: room }, today, CAPS)).toBeUndefined();
  });
});
