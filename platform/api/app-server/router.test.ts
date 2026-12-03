import { describe, expect, it } from "vitest";
import { FakeAppTokenStore } from "../app-token/fakes.js";
import { EDIT_KIND, hashAppToken } from "../app-token/token.js";
import { ALWAYS_OPEN, handleServerRequest, MAX_REQUEST_BODY_BYTES, PREFLIGHT_HEADERS, SERVER_TEXTS, type AppServerInvoker, type InvokeResult, type ServerEvent, type ServerLogEntry } from "./router.js";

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
  const logs: ServerLogEntry[] = [];
  let open = true;
  const send = (event: ServerEvent) =>
    handleServerRequest(event, { invoker, tokens, gate: { allows: () => Promise.resolve(open) }, now: () => new Date(0), log: (e) => logs.push(e) });
  return { send, calls, logs, close: () => (open = false) };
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
      headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", "access-control-allow-origin": "*" },
      body: '{"temp":21}',
    });
    expect(calls).toEqual([
      {
        name: "ssd-workshop-app-server-ada-42",
        payload: { method: "POST", path: "/weather/today", query: { units: "metric" }, headers: { "content-type": "application/json", accept: "*/*" }, body: '{"city":"Lyon"}', editor: false },
      },
    ]);
    expect(logs).toEqual([{ event: "app-server", method: "POST", outcome: "ok", status: 200, durationMs: 0 }]);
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
    expect(await send(event("OPTIONS", "x"))).toEqual({ statusCode: 204, headers: { ...PREFLIGHT_HEADERS } });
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

  it("never lets the app answer as a page or a script (served as text)", async () => {
    for (const type of ["text/html", "application/javascript", "image/svg+xml", "bad type", "text/plain\r\nset-cookie: x=1"]) {
      const { send } = setup({ kind: "ok", payload: JSON.stringify({ status: 200, type, body: "<script>x</script>" }) });
      expect((await send(event("GET", "x"))).headers?.["content-type"], type).toBe("text/plain; charset=utf-8");
    }
  });
});
