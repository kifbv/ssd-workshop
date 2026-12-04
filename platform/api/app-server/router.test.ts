import { describe, expect, it } from "vitest";
import { FakeAppCostStore } from "../app-cost/fakes.js";
import { CostGate, SERVER_CALL_RESERVATION_USD, serverCallCost } from "../app-cost/meter.js";
import { FakeAppTokenStore } from "../app-token/fakes.js";
import { EDIT_KIND, hashAppToken } from "../app-token/token.js";
import { ALWAYS_OPEN, ANSWER_TYPES, answerType, FALLBACK_ANSWER_TYPE, handleServerRequest, MAX_REQUEST_BODY_BYTES, PREFLIGHT_HEADERS, SERVER_SECURITY_HEADERS, SERVER_TEXTS, type AppServerInvoker, type InvokeResult, type ServerEvent, type ServerLogEntry } from "./router.js";

const EDIT_SECRET = "A".repeat(43);

function setup(result: InvokeResult = { kind: "ok", payload: JSON.stringify({ status: 200, type: "application/json", body: '{"temp":21}' }) }) {
  const calls: { name: string; payload: Record<string, unknown> }[] = [];
  const invoker: AppServerInvoker = {
    call: (name, payload) => {
      calls.push({ name, payload: JSON.parse(payload) as Record<string, unknown> });
      return Promise.resolve(result);
    },
    start: () => Promise.reject(new Error("not used")),
  };
  const tokens = new FakeAppTokenStore();
  tokens.tokens.set(hashAppToken(EDIT_SECRET), { app: "ada-42", nickname: "Ada-42", kind: EDIT_KIND });
  // Try 2: the apps that have server code (their registry items' key hashes).
  for (const app of ["ada-42", "bob-99"]) tokens.serverKeys.set(app, "0".repeat(64));
  const logs: ServerLogEntry[] = [];
  let on = true;
  // Ticket 3.33: the real gate on an in-memory copy of the figures (the clock stands still at 1970-01-01).
  const costs = new FakeAppCostStore();
  const gate = new CostGate(costs, () => new Date(0), async () => undefined);
  const send = (event: ServerEvent) => handleServerRequest(event, { invoker, tokens, gate, switchedOn: () => Promise.resolve(on), now: () => new Date(0), log: (e) => logs.push(e) });
  return { send, calls, logs, tokens, costs, close: () => costs.apps.set("ada-42 1970-01-01", 1), switchOff: () => (on = false) };
}
const event = (method: string, proxy: string | undefined, extra: Partial<ServerEvent> = {}): ServerEvent => ({
  requestContext: { http: { method } },
  pathParameters: { nickname: "Ada-42", ...(proxy === undefined ? {} : { proxy }) },
  headers: { "content-type": "application/json", accept: "*/*", cookie: "session=x", "x-other": "y" },
  ...extra,
});

describe("the app server router (ticket 3.32): /api/apps/<nick>/server/", () => {
  it("WHEN the page calls its server code THEN the app's own function gets a plain request and its answer comes back with CORS", async () => {
    const { send, calls, logs } = setup();
    const answer = await send(event("POST", "weather/today", { body: '{"city":"Lyon"}', queryStringParameters: { units: "metric" } }));
    expect(answer).toEqual({
      statusCode: 200,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "sandbox; default-src 'none'", "access-control-allow-origin": "*" },
      body: '{"temp":21}',
    });
    expect(calls).toEqual([
      {
        name: "ssd-workshop-app-server-ada-42",
        payload: { method: "POST", path: "/weather/today", query: { units: "metric" }, headers: { "content-type": "application/json", accept: "*/*" }, body: '{"city":"Lyon"}', editor: false },
      },
    ]);
    expect(logs).toEqual([{ event: "app-server", method: "POST", outcome: "ok", status: 200, durationMs: 0, costUsd: serverCallCost(0, 0) }]);
    expect(JSON.stringify(logs)).not.toContain("ada");
  });

  it("tells the code whether the caller holds this app's edit link, never passing the link itself", async () => {
    const { send, calls } = setup();
    await send(event("GET", undefined, { headers: { authorization: `Bearer ${EDIT_SECRET}` } }));
    expect(calls[0]?.payload).toMatchObject({ path: "/", editor: true });
    expect(JSON.stringify(calls)).not.toContain(EDIT_SECRET);
    await send(event("GET", undefined, { headers: { authorization: `Bearer ${"B".repeat(43)}` } }));
    expect(calls[1]?.payload).toMatchObject({ editor: false });
    await send({ ...event("GET", undefined, { headers: { authorization: `Bearer ${EDIT_SECRET}` } }), pathParameters: { nickname: "bob-99" } });
    expect(calls[2]).toMatchObject({ name: "ssd-workshop-app-server-bob-99", payload: { editor: false } });
  });

  it("answers the preflight itself", async () => {
    const { send, calls } = setup();
    expect(await send(event("OPTIONS", "x"))).toEqual({ statusCode: 204, headers: { ...PREFLIGHT_HEADERS, ...SERVER_SECURITY_HEADERS } });
    expect(calls).toEqual([]);
  });

  it("refuses other methods, bad nicknames, large or binary bodies before calling anything", async () => {
    const { send, calls } = setup();
    expect((await send(event("HEAD", "x"))).statusCode).toBe(405);
    expect((await send(event("PATCH", "x"))).statusCode).toBe(405);
    expect((await send({ ...event("GET", "x"), pathParameters: { nickname: "../x" } })).statusCode).toBe(404);
    expect((await send(event("POST", "x", { body: "a".repeat(MAX_REQUEST_BODY_BYTES + 1) }))).statusCode).toBe(413);
    expect((await send(event("POST", "x", { body: Buffer.from([0xff, 0xfe, 0x00]).toString("base64"), isBase64Encoded: true }))).statusCode).toBe(415);
    expect(calls).toEqual([]);
  });

  it("WHEN the app is at its running-cost cap (ticket 3.33's gate) THEN nothing runs and the page gets 429", async () => {
    const { send, calls, close } = setup();
    close();
    const answer = await send(event("GET", "x"));
    expect(answer.statusCode).toBe(429);
    expect(JSON.parse(answer.body ?? "{}")).toEqual({ message: SERVER_TEXTS.limit });
    expect(answer.headers?.["access-control-allow-origin"]).toBe("*");
    expect(calls).toEqual([]);
    expect(ALWAYS_OPEN).toBeDefined();
  });

  it("ticket 3.33: reserves the worst case before the call and settles it to the measured time after; gives it back when nothing ran", async () => {
    expect(SERVER_CALL_RESERVATION_USD).toBe(serverCallCost(15_000, 10_000));
    expect(SERVER_CALL_RESERVATION_USD).toBeGreaterThan(0.00008);
    expect(SERVER_CALL_RESERVATION_USD).toBeLessThan(0.0001);
    // 1,000 ms for the router, 800 ms for the function: 1.8 s x 0.25 GB x $0.0000133334 + 2 requests.
    expect(serverCallCost(1000, 800)).toBe(0.00000640);
    const ok = setup();
    await ok.send(event("GET", "x"));
    expect(ok.costs.figure("ada-42", "1970-01-01")).toBe(serverCallCost(0, 0));
    expect(ok.costs.totals.get("1970-01-01")).toBe(serverCallCost(0, 0));
    for (const kind of ["missing", "busy"] as const) {
      const none = setup({ kind });
      await none.send(event("GET", "x"));
      expect(none.costs.figure("ada-42", "1970-01-01"), kind).toBe(0);
    }
    const failed = setup({ kind: "failed" });
    await failed.send(event("GET", "x"));
    expect(failed.costs.figure("ada-42", "1970-01-01")).toBe(serverCallCost(0, 0));
    // Refused before the reservation (switch off, too large, bad method): nothing is counted.
    const refused = setup();
    refused.switchOff();
    await refused.send(event("GET", "x"));
    await refused.send(event("PATCH", "x"));
    expect(refused.costs.apps.size + refused.costs.totals.size).toBe(0);
  });

  it("try 2: WHEN a name has no server code (no registry item) THEN the page gets 404 and no figure is written or reserved", async () => {
    const { send, calls, costs, logs } = setup();
    for (const nickname of ["nobody-1", "Stranger", "zzz"]) {
      const answer = await send({ ...event("GET", "x"), pathParameters: { nickname } });
      expect(answer.statusCode).toBe(404);
      expect(JSON.parse(answer.body ?? "{}")).toEqual({ message: SERVER_TEXTS.noServer });
      expect(answer.headers?.["access-control-allow-origin"]).toBe("*");
    }
    expect(calls).toEqual([]);
    expect(costs.apps.size + costs.totals.size).toBe(0);
    expect(logs.map((l) => l.outcome)).toEqual(["no-server", "no-server", "no-server"]);
    expect(logs.every((l) => l.costUsd === undefined)).toBe(true);
  });

  it.each([
    [{ kind: "missing" } as InvokeResult, 404],
    [{ kind: "busy" } as InvokeResult, 429],
    [{ kind: "failed" } as InvokeResult, 502],
    [{ kind: "ok", payload: "not json" } as InvokeResult, 502],
    [{ kind: "ok", payload: JSON.stringify({ status: 99, type: "text/plain", body: "" }) } as InvokeResult, 502],
    [{ kind: "ok", payload: JSON.stringify({ status: 200, type: "text/plain", body: 5 }) } as InvokeResult, 502],
  ])("maps %j to %i", async (result, status) => {
    const { send } = setup(result);
    const answer = await send(event("GET", "x"));
    expect(answer.statusCode).toBe(status);
    expect(answer.headers?.["access-control-allow-origin"]).toBe("*");
  });

  it("never lets the app answer as a page, a style or a script: only the allow-listed types pass, the rest is octet-stream (try 2, finding A)", async () => {
    // Try 1 refused only types naming html, xml or javascript: each of these passed as active content.
    const ACTIVE = [
      "text/html", "application/xhtml+xml", "text/xsl", "application/xslt+xml", "multipart/x-mixed-replace; boundary=x", "text/ecmascript",
      "application/ecmascript", "text/jscript", "text/css", "application/javascript", "image/svg+xml", "text/vtt", "application/pdf",
      "bad type", "text/plain\r\nset-cookie: x=1", "text/plainx", "", "TEXT/HTML; charset=utf-8", "image/png", "image/jpeg", "image/gif", "image/webp",
    ];
    for (const type of ACTIVE) {
      const { send } = setup({ kind: "ok", payload: JSON.stringify({ status: 200, type, body: "<script>x</script>" }) });
      const answer = await send(event("GET", "x"));
      expect(answer.headers?.["content-type"], type).toBe(FALLBACK_ANSWER_TYPE);
      expect(answer.headers?.["x-content-type-options"], type).toBe("nosniff");
      expect(answer.headers?.["content-security-policy"], type).toBe("sandbox; default-src 'none'");
    }
    expect([...ANSWER_TYPES]).toEqual(["application/json", "text/plain", "text/csv"]);
    const ALLOWED: [string, string][] = [
      ["application/json", "application/json; charset=utf-8"],
      ["Application/JSON; charset=latin1", "application/json; charset=utf-8"],
      ["text/plain", "text/plain; charset=utf-8"],
      ["text/csv; header=present", "text/csv; charset=utf-8"],
    ];
    for (const [given, sent] of ALLOWED) {
      const { send } = setup({ kind: "ok", payload: JSON.stringify({ status: 200, type: given, body: "x" }) });
      expect((await send(event("GET", "x"))).headers?.["content-type"], given).toBe(sent);
      expect(answerType(given)).toBe(sent);
    }
    expect(answerType(undefined)).toBe(FALLBACK_ANSWER_TYPE);
  });

  it("puts nosniff and the sandbox policy on every answer, errors and refusals included", async () => {
    for (const [result, e] of [
      [{ kind: "missing" } as InvokeResult, event("GET", "x")],
      [{ kind: "failed" } as InvokeResult, event("GET", "x")],
      [undefined, event("PATCH", "x")],
      [undefined, { ...event("GET", "x"), pathParameters: { nickname: "!" } }],
    ] as const) {
      const { send } = setup(result);
      const answer = await send(e);
      expect(answer.headers, JSON.stringify(result)).toMatchObject(SERVER_SECURITY_HEADERS);
    }
  });

  it("WHEN the admin has not switched server code on (finding F) THEN nothing runs and the page gets 503 'not switched on'", async () => {
    const { send, calls, logs, switchOff } = setup();
    switchOff();
    const answer = await send(event("GET", "x"));
    expect(answer.statusCode).toBe(503);
    expect(JSON.parse(answer.body ?? "{}")).toEqual({ message: SERVER_TEXTS.off });
    expect(SERVER_TEXTS.off).toBe("Server code is not switched on in the workshop yet.");
    expect(answer.headers?.["access-control-allow-origin"]).toBe("*");
    expect(calls).toEqual([]);
    expect(logs.at(-1)).toMatchObject({ outcome: "off", status: 503 });
  });
});
