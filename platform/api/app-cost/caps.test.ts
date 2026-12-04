// Ticket 3.33's acceptance criteria, end to end over the real route handlers (server router, schedule tick, AI tasks,
// data API) sharing one in-memory copy of the running-cost figures (./fakes.ts; the table's conditions are tested in
// ./store.test.ts):
//
// 1. WHEN an app reaches its daily cap THEN its server code and AI refuse until midnight UTC and the page still loads.
// 2. WHEN all apps together reach the workshop cap THEN every app's server code and AI pause.
import { describe, expect, it } from "vitest";
import type { AiSpend, DaySpend } from "../app-ai/budget.js";
import { handleAppAiRequest } from "../app-ai/ai.js";
import { FakeAppAiModel, FakeAppAiStore, FakeMediaReader, FakeTranscriber } from "../app-ai/fakes.js";
import { APP_DATA_ROUTES, handleAppDataRequest } from "../app-data/data.js";
import { FakeAppDataStore } from "../app-data/fakes.js";
import { handleServerRequest, SERVER_TEXTS, type AppServerInvoker, type ServerEvent } from "../app-server/router.js";
import { processTick, type RegisteredServer } from "../app-server/ticks.js";
import { EDIT_KIND, hashAppToken } from "../app-token/token.js";
import type { HttpRequest, HttpResponse } from "../http.js";
import { APP_AI_TEXTS, APP_COST_TEXTS } from "../workshop/texts.js";
import { DEFAULT_SETTINGS } from "../workshop/settings.js";
import { FakeAppCostStore } from "./fakes.js";
import { CostGate, QuietCostMeter, type AppCostCaps } from "./meter.js";

const APPS = ["ada", "bob"] as const;
const tokenFor = (nickname: string): string => Buffer.from(nickname.padEnd(32, "-")).toString("base64url");

/**
 * The AI tasks' store on the shared figures: the app's and all apps' running-cost figures come from `costs` (as
 * DynamoAppAiStore reads `APPCOST#...` / `APPCOST_TOTAL`), the writer's counter stays the fake's own.
 */
class SharedAiStore extends FakeAppAiStore {
  constructor(private readonly costs: FakeAppCostStore) {
    super();
  }

  private figure(value: number | undefined, today: string): DaySpend {
    return value === undefined ? { day: undefined, usd: 0 } : { day: today, usd: value };
  }

  override async getSpend(nickname: string, writer: string, today = ""): Promise<AiSpend> {
    const base = await super.getSpend(nickname, writer);
    return { app: this.figure(this.costs.apps.get(`${nickname.toLowerCase()} ${today}`), today), writer: base.writer, all: this.figure(this.costs.totals.get(today), today) };
  }

  override async reserve(nickname: string, writer: string, spend: AiSpend, today: string, costUsd: number, caps: AppCostCaps): Promise<"reserved" | "conflict"> {
    const app = this.costs.apps.get(`${nickname.toLowerCase()} ${today}`);
    const all = this.costs.totals.get(today);
    if ((app !== undefined && !(app < caps.appUsd)) || (all !== undefined && !(all < caps.allAppsUsd))) return "conflict";
    const result = await super.reserve(nickname, writer, spend, today, costUsd, caps);
    if (result === "reserved") await this.costs.add(nickname, today, costUsd);
    return result;
  }

  override async settle(nickname: string, writer: string, today: string, deltaUsd: number): Promise<void> {
    await super.settle(nickname, writer, today, deltaUsd);
    await this.costs.add(nickname, today, deltaUsd);
  }
}

function setup() {
  const clock = { now: new Date("2026-12-04T22:00:00.000Z").getTime() };
  const now = () => new Date(clock.now);
  const costs = new FakeAppCostStore();
  const gate = new CostGate(costs, now, async () => undefined);

  // Server code: every call answers 200 at once.
  const invoked: string[] = [];
  const invoker: AppServerInvoker = {
    call: (name) => {
      invoked.push(name);
      return Promise.resolve({ kind: "ok", payload: JSON.stringify({ status: 200, type: "application/json", body: '{"ok":true}' }) });
    },
    start: (name) => {
      invoked.push(`schedule ${name}`);
      return Promise.resolve({ kind: "ok", payload: "" });
    },
  };
  const app = new FakeAppDataStore();
  const ai = new SharedAiStore(costs);
  ai.settings = { ...DEFAULT_SETTINGS, appAiEnabled: true };
  const model = new FakeAppAiModel();
  model.next = { input: undefined, text: "An answer.", inputTokens: 500, outputTokens: 50 };
  for (const nickname of APPS) {
    app.live.add(nickname);
    ai.live.add(nickname);
    for (const tokens of [app.tokens, ai.tokens]) tokens.tokens.set(hashAppToken(tokenFor(nickname)), { app: nickname, nickname, kind: EDIT_KIND });
    // The app has server code (its registry item; try 2: the router answers 404 without one).
    app.tokens.serverKeys.set(nickname.toLowerCase(), "0".repeat(64));
  }

  const server = (nickname: string): Promise<HttpResponse> => {
    const event: ServerEvent = { requestContext: { http: { method: "GET" } }, pathParameters: { nickname, proxy: "hello" }, headers: {} };
    return handleServerRequest(event, { invoker, tokens: app.tokens, gate, switchedOn: () => Promise.resolve(true), now, log: () => undefined });
  };
  const askAi = (nickname: string): Promise<HttpResponse> =>
    handleAppAiRequest(
      {
        routeKey: "POST /api/apps/{nickname}/ai",
        pathParameters: { nickname },
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenFor(nickname)}` },
        body: JSON.stringify({ task: "ask", prompt: "Say hello." }),
      },
      { store: ai, tokens: ai.tokens, media: new FakeMediaReader(), model, transcriber: new FakeTranscriber(), now, log: () => undefined, pause: async () => undefined, sleep: async () => undefined },
    );
  const data = (method: "GET" | "PUT", nickname: string): Promise<HttpResponse> => {
    const request: HttpRequest = {
      routeKey: APP_DATA_ROUTES[method === "GET" ? 0 : 1] ?? "",
      pathParameters: { nickname, key: "notes" },
      headers: method === "PUT" ? { "content-type": "application/json", authorization: `Bearer ${tokenFor(nickname)}` } : {},
      ...(method === "PUT" ? { body: '"hello"' } : {}),
    };
    return handleAppDataRequest(request, { store: app, tokens: app.tokens, now, log: () => undefined, pause: async () => undefined, meter: new QuietCostMeter(costs, now) });
  };
  const tick = (schedules: RegisteredServer[]) =>
    processTick(JSON.stringify({ tick: new Date(Math.floor(clock.now / 900_000) * 900_000).toISOString() }), {
      registry: { withSchedules: () => Promise.resolve(schedules), claimSlot: () => Promise.resolve(true) },
      invoker,
      gate,
      switchedOn: () => Promise.resolve(true),
      now,
      log: () => undefined,
    });
  return { clock, costs, invoked, model, server, askAi, data, tick };
}

const message = (answer: HttpResponse): unknown => (JSON.parse(answer.body ?? "{}") as { message?: unknown }).message;

describe("ticket 3.33 criterion 1: an app at its daily cap", () => {
  it("WHEN an app reaches its daily cap THEN its server code and AI refuse until midnight UTC and the page still loads", async () => {
    const t = setup();
    expect(APP_DATA_ROUTES[0]).toBe("GET /api/apps/{nickname}/data/{key}");
    // Every kind of cost adds to the one figure: server code, AI, a data write.
    expect((await t.server("ada")).statusCode).toBe(200);
    expect((await t.askAi("ada")).statusCode).toBe(200);
    expect((await t.data("PUT", "ada")).statusCode).toBe(204);
    const spent = t.costs.figure("ada", "2026-12-04");
    expect(spent).toBeGreaterThan(0);
    // The rest of today's $1 is spent (by more of the same calls).
    t.costs.apps.set("ada 2026-12-04", 1);
    t.invoked.length = 0;
    const calls = t.model.calls.length;

    const refused = await t.server("ada");
    expect(refused.statusCode).toBe(429);
    expect(message(refused)).toBe(SERVER_TEXTS.limit);
    expect(SERVER_TEXTS.limit).toBe(APP_COST_TEXTS.appLimit);
    expect(APP_COST_TEXTS.appLimit).toBe("This app has reached its limit for today. It works again after midnight UTC.");
    const ai = await t.askAi("ada");
    expect(ai.statusCode).toBe(429);
    expect(message(ai)).toBe(APP_AI_TEXTS.appBudget);
    expect(APP_AI_TEXTS.appBudget).toBe(APP_COST_TEXTS.appLimit);
    await t.tick([{ nickname: "ada", schedules: [{ name: "q", every: 15 }] }]);
    expect(t.invoked).toEqual([]);
    expect(t.model.calls.length).toBe(calls);
    // A refused call adds nothing.
    expect(t.costs.figure("ada", "2026-12-04")).toBe(1);

    // The page still loads: its data reads (and writes, already capped by their own byte budget) keep working.
    const read = await t.data("GET", "ada");
    expect(read.statusCode).toBe(200);
    expect(JSON.parse(read.body ?? "null")).toBe("hello");
    expect((await t.data("PUT", "ada")).statusCode).toBe(204);
    // Another app is not affected.
    expect((await t.server("bob")).statusCode).toBe(200);

    // Still refused just before midnight UTC; working again just after.
    t.clock.now = new Date("2026-12-04T23:59:59.000Z").getTime();
    expect((await t.server("ada")).statusCode).toBe(429);
    t.clock.now = new Date("2026-12-05T00:00:01.000Z").getTime();
    expect((await t.server("ada")).statusCode).toBe(200);
    expect((await t.askAi("ada")).statusCode).toBe(200);
    expect(t.costs.figure("ada", "2026-12-05")).toBeGreaterThan(0);
  });
});

describe("ticket 3.33 criterion 2: all apps at the workshop's cap", () => {
  it("WHEN all apps together reach the workshop cap THEN every app's server code and AI pause", async () => {
    const t = setup();
    expect((await t.server("bob")).statusCode).toBe(200);
    // All apps together reach $15 today (ada's own figure stays far under its $1).
    t.costs.totals.set("2026-12-04", 15);
    t.invoked.length = 0;
    const calls = t.model.calls.length;
    for (const nickname of APPS) {
      const server = await t.server(nickname);
      expect([nickname, server.statusCode, message(server)]).toEqual([nickname, 429, SERVER_TEXTS.workshopLimit]);
      const ai = await t.askAi(nickname);
      expect([nickname, ai.statusCode, message(ai)]).toEqual([nickname, 429, APP_AI_TEXTS.workshopBudget]);
      expect((await t.data("GET", nickname)).statusCode).toBe(200); // the page still reads its data
    }
    expect(SERVER_TEXTS.workshopLimit).toBe("Apps have reached the workshop's limit for today. They work again after midnight UTC.");
    await t.tick(APPS.map((nickname) => ({ nickname, schedules: [{ name: "q", every: 15 }] })));
    expect(t.invoked).toEqual([]);
    expect(t.model.calls.length).toBe(calls);
    expect(t.costs.totals.get("2026-12-04")).toBe(15);
    // Next UTC day: every app runs again.
    t.clock.now = new Date("2026-12-05T00:00:01.000Z").getTime();
    for (const nickname of APPS) expect((await t.server(nickname)).statusCode).toBe(200);
  });

  it("WHEN the admin lowers the workshop cap below today's total THEN apps pause at once (the caps are read at every call)", async () => {
    const t = setup();
    expect((await t.server("ada")).statusCode).toBe(200);
    t.costs.caps_ = { appUsd: 1, allAppsUsd: 0.00001 };
    t.costs.totals.set("2026-12-04", 0.00001);
    expect((await t.server("bob")).statusCode).toBe(429);
  });
});
