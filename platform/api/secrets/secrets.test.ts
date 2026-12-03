// Ticket 3.31: the Secrets form's routes, end to end on the in-memory session table, conversation and specs, and the
// real store (./store.ts) over in-memory SSM and table senders. Every fake keeps every command and item, so the tests can
// look for a secret's value everywhere it must never be: logs, answers, table items, conversation items.
import { describe, expect, it } from "vitest";
import { FakeConversationTable } from "../conversation/fakes.js";
import type { HttpRequest, HttpResponse } from "../http.js";
import { SESSION_COOKIE } from "../session/session.js";
import { SECRET_TEXTS } from "../workshop/texts.js";
import { createHandler, logEntry } from "../handlers/secrets.js";
import { FakeParameters, FakeSecretDates } from "./fakes.js";
import {
  LIST_ROUTE,
  MAX_SECRET_VALUE_BYTES,
  REMOVE_ROUTE,
  SAVE_ROUTE,
  SECRET_BODY_LIMITS,
  handleSecretsRequest,
  type SecretsDeps,
  type SecretsLogEntry,
} from "./secrets.js";
import { AwsSecretStore } from "./store.js";

const START = new Date("2026-12-03T10:00:00.000Z");
const START_S = START.getTime() / 1000;
const token = (n: number): string => Buffer.alloc(32, n).toString("base64url");
const ADA = token(1);
const BOB = token(2);
const NEW = token(3);

/** A stand-in value, built at run time (never a key-like literal in the repository). */
const VALUE = ["value", "-of-", "Ada", "-", "7Q2x"].join("");

const specWith = (secrets: string): string => `# Weather board

\`\`\`mermaid
flowchart TD
  home[Home] -->|reads| weather[Weather service]
\`\`\`

## What it does
Today's weather for the office.

## Screens
- Home: the forecast.

## Data it keeps
- Nothing.

## Secrets
${secrets}`;

const ADA_SPEC = specWith("- WEATHER_KEY: the key of your OpenWeather account, to read the forecast.\n- `MAP_TOKEN` - your map service token");
const BOB_SPEC = specWith("- BOB_KEY: Bob's own key.");

function setup() {
  const table = new FakeConversationTable();
  table.addParticipant("ada-1", "Ada-Runner", ADA, START_S + 3600, "building");
  table.addParticipant("bob-2", "Bob", BOB, START_S + 3600, "spec");
  table.addParticipant("new-3", undefined, NEW, START_S + 3600, "nickname");
  table.conversations.set("ada-1", { state: "open", latestSpecVersion: 1, approvedSpecVersion: 1 });
  table.specs.set("ada-1", [{ version: 1, text: ADA_SPEC, messageId: "m", createdAt: "x", approvedAt: "x" }]);
  table.conversations.set("bob-2", { state: "open", latestSpecVersion: 1 });
  table.specs.set("bob-2", [{ version: 1, text: BOB_SPEC, messageId: "m", createdAt: "x" }]);
  const parameters = new FakeParameters();
  const dates = new FakeSecretDates();
  const logs: SecretsLogEntry[] = [];
  let clock = START;
  const deps: SecretsDeps = {
    sessions: table,
    specs: table,
    store: new AwsSecretStore(parameters, dates, "ssd-workshop-data"),
    now: () => clock,
    log: (entry) => logs.push(entry),
  };
  const answers: HttpResponse[] = [];
  const send = async (request: HttpRequest): Promise<HttpResponse> => {
    const answer = await handleSecretsRequest(request, deps);
    answers.push(answer);
    return answer;
  };
  /** Everything a value must never reach but SSM: logs, answers, table commands and items, the conversation's items. */
  const everywhereButSsm = (): string =>
    JSON.stringify({ logs, answers, dates: dates.commands, items: [...dates.items.values()].map((m) => [...m.values()]), table: [...table.messages.values()].map((m) => [...m.values()]), specs: [...table.specs.values()], replies: [...table.replies.values()].map((m) => [...m.values()]) });
  return { table, parameters, dates, logs, deps, send, everywhereButSsm, advance: (ms: number) => (clock = new Date(clock.getTime() + ms)) };
}

const cookie = (t: string): string[] => [`${SESSION_COOKIE}=${t}`];
const json = { "content-type": "application/json" };
const list = (t?: string): HttpRequest => ({ routeKey: LIST_ROUTE, ...(t === undefined ? {} : { cookies: cookie(t) }) });
const save = (t: string | undefined, name: string, body: unknown, headers: Record<string, string> = json): HttpRequest => ({
  routeKey: SAVE_ROUTE,
  pathParameters: { name },
  headers,
  body: typeof body === "string" ? body : JSON.stringify(body),
  ...(t === undefined ? {} : { cookies: cookie(t) }),
});
const remove = (t: string | undefined, name: string): HttpRequest => ({ routeKey: REMOVE_ROUTE, pathParameters: { name }, ...(t === undefined ? {} : { cookies: cookie(t) }) });
const bodyOf = (answer: HttpResponse): Record<string, unknown> => JSON.parse(answer.body ?? "{}") as Record<string, unknown>;

describe("GET /api/secrets", () => {
  it("lists the spec's secrets with what each is for, none set yet", async () => {
    const { send } = setup();
    const answer = await send(list(ADA));
    expect(answer.statusCode).toBe(200);
    expect(bodyOf(answer)).toEqual({
      secrets: [
        { name: "WEATHER_KEY", purpose: "the key of your OpenWeather account, to read the forecast.", inSpec: true, setAt: null },
        { name: "MAP_TOKEN", purpose: "your map service token", inSpec: true, setAt: null },
      ],
    });
  });

  it("reads step 2's newest version, and at step 4 the live spec plus an open proposal", async () => {
    const { send, table } = setup();
    expect((bodyOf(await send(list(BOB))).secrets as { name: string }[]).map((s) => s.name)).toEqual(["BOB_KEY"]);
    table.specs.get("ada-1")?.push({ version: 2, text: specWith("- WEATHER_KEY: same.\n- MAIL_PASSWORD: new one"), messageId: "m2", createdAt: "y" });
    table.conversations.set("ada-1", { state: "open", latestSpecVersion: 2, approvedSpecVersion: 1, proposedSpecVersion: 2 });
    expect((bodyOf(await send(list(ADA))).secrets as { name: string }[]).map((s) => s.name)).toEqual(["WEATHER_KEY", "MAP_TOKEN", "MAIL_PASSWORD"]);
  });

  it("answers an empty list before a nickname or a spec", async () => {
    const { send } = setup();
    expect(bodyOf(await send(list(NEW)))).toEqual({ secrets: [] });
  });

  it("shows when a secret was set, never its value, and keeps one the spec no longer names (to remove it)", async () => {
    const { send, table, everywhereButSsm } = setup();
    expect((await send(save(ADA, "WEATHER_KEY", { value: VALUE }))).statusCode).toBe(200);
    table.specs.set("ada-1", [{ version: 1, text: specWith("- MAP_TOKEN: map"), messageId: "m", createdAt: "x", approvedAt: "x" }]);
    const answer = await send(list(ADA));
    expect(bodyOf(answer)).toEqual({
      secrets: [
        { name: "MAP_TOKEN", purpose: "map", inSpec: true, setAt: null },
        { name: "WEATHER_KEY", purpose: "", inSpec: false, setAt: START.toISOString() },
      ],
    });
    expect(everywhereButSsm()).not.toContain(VALUE);
  });

  it("answers 401 to a signed-out caller and an unknown or expired session", async () => {
    const { send, logs } = setup();
    expect((await send(list())).statusCode).toBe(401);
    expect((await send(list(token(9)))).statusCode).toBe(401);
    expect(logs.every((l) => l.outcome === "unauthorized" && l.status === 401)).toBe(true);
  });
});

describe("PUT /api/secrets/{name} (criterion 1: the value reaches SSM only)", () => {
  it("stores a SecureString at /ssd-workshop/apps/<lower-cased nickname>/<NAME>, with the AWS-managed key, standard tier", async () => {
    const { send, parameters, dates, logs, everywhereButSsm } = setup();
    const answer = await send(save(ADA, "WEATHER_KEY", { value: `  ${VALUE}\n` }));
    expect(answer.statusCode).toBe(200);
    expect(bodyOf(answer)).toEqual({ name: "WEATHER_KEY", setAt: START.toISOString() });
    expect([...parameters.parameters.entries()]).toEqual([["/ssd-workshop/apps/ada-runner/WEATHER_KEY", { value: VALUE, type: "SecureString", tier: "Standard" }]]);
    expect(parameters.commands).toEqual([{ Name: "/ssd-workshop/apps/ada-runner/WEATHER_KEY", Value: VALUE, Type: "SecureString", Overwrite: true, Tier: "Standard" }]);
    // The table keeps the date and, since ticket 3.32, the value's fingerprint for the deploy check (never the value).
    expect([...(dates.items.get("APPSECRET#ada-runner")?.values() ?? [])]).toEqual([
      {
        pk: { S: "APPSECRET#ada-runner" },
        sk: { S: "SECRET#WEATHER_KEY" },
        setAt: { S: START.toISOString() },
        bytes: { N: String(Buffer.byteLength(VALUE)) },
        window: { N: expect.stringMatching(/^\d+$/) as unknown as string },
        salt: { S: expect.stringMatching(/^[0-9a-f]{32}$/) as unknown as string },
        hash: { S: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown as string },
      },
    ]);
    expect(logs).toEqual([{ event: "secrets", route: "save", outcome: "saved", status: 200, name: "WEATHER_KEY" }]);
    expect(everywhereButSsm()).not.toContain(VALUE);
    expect(everywhereButSsm()).not.toContain(VALUE.slice(0, 8));
  });

  it("Replace overwrites the value and the date", async () => {
    const { send, parameters, advance } = setup();
    await send(save(ADA, "WEATHER_KEY", { value: VALUE }));
    advance(30 * 60_000);
    const answer = await send(save(ADA, "WEATHER_KEY", { value: `${VALUE}-2` }));
    expect(bodyOf(answer)["setAt"]).toBe("2026-12-03T10:30:00.000Z");
    expect(parameters.parameters.get("/ssd-workshop/apps/ada-runner/WEATHER_KEY")?.value).toBe(`${VALUE}-2`);
  });

  it("refuses a name the spec does not list (404) and stores nothing", async () => {
    const { send, parameters, dates } = setup();
    const answer = await send(save(ADA, "OTHER_KEY", { value: VALUE }));
    expect(answer.statusCode).toBe(404);
    expect(bodyOf(answer)).toEqual({ message: SECRET_TEXTS.notInSpec });
    expect(parameters.commands).toEqual([]);
    expect(dates.commands).toEqual([]);
  });

  it("criterion 2: another participant's name is not theirs to set; each acts only on their own app", async () => {
    const { send, parameters, logs } = setup();
    // Bob's spec does not name Ada's secret: 404. Nothing in the request can name Ada's app.
    expect((await send(save(BOB, "WEATHER_KEY", { value: VALUE }))).statusCode).toBe(404);
    expect((await send(remove(BOB, "WEATHER_KEY"))).statusCode).toBe(200);
    expect((await send(save(BOB, "BOB_KEY", { value: VALUE }))).statusCode).toBe(200);
    expect([...parameters.parameters.keys()]).toEqual(["/ssd-workshop/apps/bob/BOB_KEY"]);
    expect(parameters.commands.map((c) => (c as { Name: string }).Name).every((n) => n.startsWith("/ssd-workshop/apps/bob/"))).toBe(true);
    expect(logs.map((l) => l.status)).toEqual([404, 200, 200]);
  });

  it("criterion 2: a signed-out caller gets 401 and nothing is stored or read", async () => {
    const { send, parameters, dates } = setup();
    expect((await send(save(undefined, "WEATHER_KEY", { value: VALUE }))).statusCode).toBe(401);
    expect((await send(remove(undefined, "WEATHER_KEY"))).statusCode).toBe(401);
    expect(parameters.commands).toEqual([]);
    expect(dates.commands).toEqual([]);
  });

  it("refuses wrong shapes without echoing the value", async () => {
    const { send, parameters, logs, everywhereButSsm } = setup();
    const cases: [HttpRequest, number][] = [
      [save(ADA, "WEATHER_KEY", { value: VALUE }, { "content-type": "text/plain" }), 415],
      [save(ADA, "WEATHER_KEY", `{"value": "${VALUE}"`), 400],
      [save(ADA, "WEATHER_KEY", { value: 42 }), 400],
      [save(ADA, "WEATHER_KEY", { value: "   " }), 400],
      [save(ADA, "WEATHER_KEY", { value: VALUE, other: VALUE }), 400],
      [save(ADA, "WEATHER_KEY", [VALUE]), 400],
      [save(ADA, "weather_key", { value: VALUE }), 404],
      [save(ADA, "1KEY", { value: VALUE }), 404],
      [save(ADA, `K${"E".repeat(64)}`, { value: VALUE }), 404],
      [save(ADA, "../KEY", { value: VALUE }), 404],
      [{ routeKey: SAVE_ROUTE, cookies: cookie(ADA), headers: json, body: JSON.stringify({ value: VALUE }) }, 404],
      [{ routeKey: "POST /api/secrets/{name}", cookies: cookie(ADA), pathParameters: { name: "WEATHER_KEY" }, headers: json, body: JSON.stringify({ value: VALUE }) }, 404],
    ];
    for (const [request, status] of cases) expect((await send(request)).statusCode, JSON.stringify(request.pathParameters)).toBe(status);
    expect(parameters.commands).toEqual([]);
    expect(everywhereButSsm()).not.toContain(VALUE);
    // A malformed name from the path is never logged.
    expect(logs.filter((l) => l.name !== undefined).map((l) => l.name)).toEqual(["WEATHER_KEY", "WEATHER_KEY", "WEATHER_KEY", "WEATHER_KEY", "WEATHER_KEY", "WEATHER_KEY"]);
  });

  it("takes values of 1 to 4,096 bytes and refuses longer ones (also as base64 and as escapes)", async () => {
    const { send, parameters } = setup();
    expect((await send(save(ADA, "WEATHER_KEY", { value: "x".repeat(MAX_SECRET_VALUE_BYTES) }))).statusCode).toBe(200);
    expect((await send(save(ADA, "WEATHER_KEY", { value: "x".repeat(MAX_SECRET_VALUE_BYTES + 1) }))).statusCode).toBe(400);
    expect((await send(save(ADA, "WEATHER_KEY", { value: "é".repeat(2049) }))).statusCode).toBe(400);
    expect((await send(save(ADA, "WEATHER_KEY", { value: "\u0001".repeat(MAX_SECRET_VALUE_BYTES) }))).statusCode).toBe(200);
    const big = { ...save(ADA, "WEATHER_KEY", { value: "y".repeat(SECRET_BODY_LIMITS.maxRawBodyBytes) }) };
    const tooBig = await send(big);
    expect(tooBig.statusCode).toBe(400);
    expect(bodyOf(tooBig)).toEqual({ message: SECRET_TEXTS.badValue });
    const b64 = { ...save(ADA, "WEATHER_KEY", {}), isBase64Encoded: true, body: Buffer.from(JSON.stringify({ value: VALUE })).toString("base64") };
    expect((await send(b64)).statusCode).toBe(200);
    expect(parameters.parameters.get("/ssd-workshop/apps/ada-runner/WEATHER_KEY")?.value).toBe(VALUE);
  });

  it("keeps at most 20 secrets per app (409), and Replace still works at 20", async () => {
    const { send, table, dates } = setup();
    const names = Array.from({ length: 21 }, (_, i) => `KEY_${i}`);
    table.specs.set("ada-1", [{ version: 1, text: specWith(names.map((n) => `- ${n}: one`).join("\n")), messageId: "m", createdAt: "x", approvedAt: "x" }]);
    // The spec's 21st name is beyond the 20 the form shows: not in the spec for the route.
    expect((bodyOf(await send(list(ADA))).secrets as unknown[]).length).toBe(20);
    expect((await send(save(ADA, "KEY_20", { value: VALUE }))).statusCode).toBe(404);
    for (const name of names.slice(0, 20)) expect((await send(save(ADA, name, { value: VALUE }))).statusCode).toBe(200);
    // 20 stored; a stored one no longer named plus a new name: the new one is refused.
    table.specs.set("ada-1", [{ version: 1, text: specWith("- NEW_ONE: x\n- KEY_0: y"), messageId: "m", createdAt: "x", approvedAt: "x" }]);
    const refused = await send(save(ADA, "NEW_ONE", { value: VALUE }));
    expect(refused.statusCode).toBe(409);
    expect(bodyOf(refused)).toEqual({ message: SECRET_TEXTS.tooMany, reason: "too-many" });
    expect((await send(save(ADA, "KEY_0", { value: VALUE }))).statusCode).toBe(200);
    expect((await send(remove(ADA, "KEY_5"))).statusCode).toBe(200);
    expect((await send(save(ADA, "NEW_ONE", { value: VALUE }))).statusCode).toBe(200);
    expect(dates.items.get("APPSECRET#ada-runner")?.size).toBe(20);
  });

  it("a failure is a 500 logged by error name only (never the value or the error's message)", async () => {
    const { send, parameters, logs, everywhereButSsm } = setup();
    parameters.failWith = Object.assign(new Error(`bad value ${VALUE}`), { name: "ValidationException" });
    const answer = await send(save(ADA, "WEATHER_KEY", { value: VALUE }));
    expect(answer.statusCode).toBe(500);
    expect(logs.at(-1)).toEqual({ event: "secrets", route: "save", outcome: "failed", status: 500, name: "WEATHER_KEY", error: "ValidationException" });
    expect(everywhereButSsm()).not.toContain(VALUE);
  });
});

describe("DELETE /api/secrets/{name}", () => {
  it("removes the value and its date; removing again answers the same", async () => {
    const { send, parameters, dates } = setup();
    await send(save(ADA, "WEATHER_KEY", { value: VALUE }));
    const answer = await send(remove(ADA, "WEATHER_KEY"));
    expect(answer.statusCode).toBe(200);
    expect(bodyOf(answer)).toEqual({ name: "WEATHER_KEY", setAt: null });
    expect(parameters.parameters.size).toBe(0);
    expect(dates.items.get("APPSECRET#ada-runner")?.size).toBe(0);
    expect((await send(remove(ADA, "WEATHER_KEY"))).statusCode).toBe(200);
    expect((bodyOf(await send(list(ADA))).secrets as { setAt: unknown }[]).every((s) => s.setAt === null)).toBe(true);
  });

  it("a caller without a nickname has no app: 404", async () => {
    const { send, parameters } = setup();
    expect((await send(remove(NEW, "WEATHER_KEY"))).statusCode).toBe(404);
    expect((await send(save(NEW, "WEATHER_KEY", { value: VALUE }))).statusCode).toBe(404);
    expect(parameters.commands).toEqual([]);
  });
});

describe("the handler's log line", () => {
  it("prints the entry as one JSON line, nothing else", () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: string) => lines.push(line);
    try {
      logEntry({ event: "secrets", route: "save", outcome: "saved", status: 200, name: "WEATHER_KEY" });
    } finally {
      console.log = original;
    }
    expect(lines).toEqual(['{"event":"secrets","route":"save","outcome":"saved","status":200,"name":"WEATHER_KEY"}']);
  });

  it("createHandler answers like the route on the same dependencies", async () => {
    const { deps } = setup();
    expect((await createHandler(deps)(list(ADA))).statusCode).toBe(200);
  });
});
