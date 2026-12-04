// Ticket 3.32: workshopData.server of templates/basic/workshop-data.js, in Playwright's Chromium under the apps' REAL
// sandbox CSP (opaque origin), against the REAL router (`handleServerRequest`) behind a local server, whose stand-in
// invoker answers as an app's function would: the router's own checks judge what the helper sends, and its own answers
// (CORS, errors) come back to the page.
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { APPS_CONTENT_SECURITY_POLICY } from "../../../infra/lib/config.js";
import { ALWAYS_OPEN, handleServerRequest, SERVER_TEXTS, type InvokeResult } from "../app-server/router.js";
import { FakeAppTokenStore } from "../app-token/fakes.js";
import { EDIT_KIND, hashAppToken } from "../app-token/token.js";

const CLIENT = readFileSync(fileURLToPath(new URL("../../../templates/basic/workshop-data.js", import.meta.url)), "utf8");
const NICKNAME = "test-nick";
const TOKEN = Buffer.alloc(32, 7).toString("base64url");
const PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <script src="workshop-data.js"></script>
    <title>Server test</title>
    <link rel="icon" href="data:,">
  </head>
  <body><p>Server test</p></body>
</html>`;

/** What the app's function received, and what it answers next. */
let received: Record<string, unknown>[];
let next: InvokeResult;
let server: Server;
let origin: string;
let browser: Browser;
let context: BrowserContext;
let page: Page;

const readBody = (request: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });

beforeAll(async () => {
  const tokens = new FakeAppTokenStore();
  tokens.tokens.set(hashAppToken(TOKEN), { app: NICKNAME, nickname: NICKNAME, kind: EDIT_KIND });
  // The app has server code: its registry item (3.33 try 2: the router answers 404 for a name without one). No key matches this hash.
  tokens.serverKeys.set(NICKNAME.toLowerCase(), "0".repeat(64));
  server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://localhost");
      const path = url.pathname;
      if (path === `/apps/${NICKNAME}/` || path === `/apps/${NICKNAME}/workshop-data.js`) {
        const script = path.endsWith(".js");
        response.writeHead(200, { "content-type": script ? "text/javascript" : "text/html", "content-security-policy": APPS_CONTENT_SECURITY_POLICY, "x-content-type-options": "nosniff" });
        response.end(script ? CLIENT : PAGE);
        return;
      }
      const prefix = `/api/apps/${NICKNAME}/server`;
      if (path === prefix || path.startsWith(`${prefix}/`)) {
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(request.headers)) if (typeof value === "string") headers[name] = value;
        const text = await readBody(request);
        const query = Object.fromEntries(url.searchParams);
        const rest = path.slice(prefix.length + 1);
        const answer = await handleServerRequest(
          {
            requestContext: { http: { method: request.method ?? "" } },
            pathParameters: { nickname: NICKNAME, ...(rest === "" ? {} : { proxy: decodeURIComponent(rest) }) },
            headers,
            ...(Object.keys(query).length > 0 ? { queryStringParameters: query } : {}),
            ...(text === "" ? {} : { body: text }),
          },
          {
            invoker: {
              call: (_name, payload) => {
                received.push(JSON.parse(payload) as Record<string, unknown>);
                return Promise.resolve(next);
              },
              start: () => Promise.reject(new Error("not used")),
            },
            tokens,
            gate: ALWAYS_OPEN,
            switchedOn: () => Promise.resolve(true),
            now: () => new Date(),
            log: () => undefined,
          },
        );
        response.writeHead(answer.statusCode, answer.headers as Record<string, string>);
        response.end(answer.body ?? "");
        return;
      }
      response.writeHead(404).end();
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise((resolve) => server?.close(resolve));
});

beforeEach(async () => {
  received = [];
  next = { kind: "ok", payload: JSON.stringify({ status: 200, type: "application/json", body: '{"temperature":17.3}' }) };
  context = await browser.newContext();
  page = await context.newPage();
});

afterEach(async () => {
  await context.close();
});

/** Runs `workshopData.server(...)` in the page and gives its answer or its error's message. */
const callInPage = (args: string): Promise<{ ok: boolean; value: unknown }> =>
  page.evaluate(`workshopData.server(${args}).then((value) => ({ ok: true, value }), (error) => ({ ok: false, value: error.message }))`);

describe("workshopData.server (ticket 3.32): the page calls its app's server code through the real router", () => {
  it("WHEN the page asks with a path and a query THEN the code gets a plain GET and the page the parsed answer", async () => {
    await page.goto(`${origin}/apps/${NICKNAME}/`);
    expect(await callInPage(`"weather", { query: { city: "Lyon" } }`)).toEqual({ ok: true, value: { temperature: 17.3 } });
    expect(received).toEqual([{ method: "GET", path: "/weather", query: { city: "Lyon" }, headers: { accept: "application/json" }, body: "", editor: false }]);
  });

  it("WHEN the page sends a body with the edit link open THEN the code gets the JSON text and editor true, never the link", async () => {
    await page.goto(`${origin}/apps/${NICKNAME}/#edit=${TOKEN}`);
    next = { kind: "ok", payload: JSON.stringify({ status: 201, type: "text/plain", body: "kept" }) };
    expect(await callInPage(`"notes/today", { method: "post", body: { text: "Hi" } }`)).toEqual({ ok: true, value: "kept" });
    expect(received).toEqual([{ method: "POST", path: "/notes/today", query: {}, headers: { "content-type": "application/json", accept: "application/json" }, body: '{"text":"Hi"}', editor: true }]);
    expect(JSON.stringify(received)).not.toContain(TOKEN);
  });

  it("WHEN the router or the code refuses THEN the page gets an error carrying the message", async () => {
    await page.goto(`${origin}/apps/${NICKNAME}/`);
    next = { kind: "missing" };
    expect(await callInPage(`"weather"`)).toEqual({ ok: false, value: SERVER_TEXTS.noServer });
    next = { kind: "ok", payload: JSON.stringify({ status: 503, type: "application/json", body: JSON.stringify({ message: "This app's WEATHER_KEY is not set yet." }) }) };
    expect(await callInPage(`"weather"`)).toEqual({ ok: false, value: "This app's WEATHER_KEY is not set yet." });
    next = { kind: "ok", payload: JSON.stringify({ status: 500, type: "text/plain", body: "boom" }) };
    expect(await callInPage(`"weather"`)).toEqual({ ok: false, value: "The app's server code answered with an error (500)." });
  });

  it("refuses a bad path, method or body before sending anything", async () => {
    await page.goto(`${origin}/apps/${NICKNAME}/`);
    for (const args of [`"../data/x"`, `"a//b"`, `"https://other.example/x"`, `"x", { method: "PATCH" }`, `"x", { body: "hi" }`, `"x", { method: "DELETE", body: {} }`, `"x", []`]) {
      expect((await callInPage(args)).ok, args).toBe(false);
    }
    expect(received).toEqual([]);
  });
});
