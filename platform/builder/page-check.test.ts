// Ticket 3.37: the builder's check_page tool in real Chromium, on apps written to temporary workspaces: errors with their
// file line, failed and blocked loads, actions before the screenshots, the network fence, and the per-build limits.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { connect as tcpConnect, createServer as createTcpServer } from "node:net";
import { gzipSync } from "node:zlib";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { selfSignedCertificate } from "../api/build/test-certificate.js";
import {
  checkPage,
  CLOSE_WAIT_MS,
  finalPageCheck,
  DEAD_PROXY,
  errorCount,
  launchOptions,
  MAX_ANSWER_BYTES,
  MAX_PAGE_CHECKS,
  MAX_SOCKET_MESSAGE_BYTES,
  MAX_SOCKET_TOTAL_BYTES,
  MAX_SOCKET_WAITING_BYTES,
  nodeOutboundFetch,
  outboundAgentOptions,
  outboundHeaders,
  PAGE_CHECK_TIMEOUT_MS,
  PAGE_CHECK_TOO_LONG,
  PAGE_CHECKS_SPENT,
  pageHeaders,
  PageChecks,
  reportText,
  TOO_LARGE,
  type OutboundFetch,
  type OutboundSocket,
  type PageCheckLog,
  type PageCheckReport,
} from "./page-check.js";

const folders: string[] = [];
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

/** A workspace with an index.html loading workshop-data.js (the platform's) and app.js, plus `files`. */
function app(files: Record<string, string>, body = ""): string {
  const dir = mkdtempSync(join(tmpdir(), "ssd-page-check-"));
  folders.push(dir);
  const index = `<!doctype html><html><head><meta charset="utf-8"><title>T</title><script src="workshop-data.js"></script><script src="app.js" defer></script></head><body>${body}</body></html>`;
  for (const [path, text] of Object.entries({ "index.html": index, "app.js": "", ...files })) writeFileSync(join(dir, path), text);
  return dir;
}

/** A check that must finish (not run out of time). */
async function finished(...args: Parameters<typeof checkPage>): Promise<PageCheckReport> {
  const report = await checkPage(...args);
  if (report === undefined) throw new Error("the check ran out of time");
  return report;
}

// The fence's DNS: every name is public here (no lookup leaves the test).
const PUBLIC_DNS = { resolve: async (): Promise<string[]> => ["93.184.216.34"] };

/** A local server that must never be reached: it counts every request. */
let local: Server;
let localPort = 0;
const localHits: string[] = [];
beforeAll(async () => {
  local = createServer((request, response) => {
    localHits.push(request.url ?? "");
    response.end("secret");
  });
  await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", () => resolve()));
  localPort = (local.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((resolve) => local.close(() => resolve())));

/** The colour at the middle of a JPEG screenshot, read in Chromium (no file, no network). */
let reader: Browser;
beforeAll(async () => {
  reader = await chromium.launch();
});
afterAll(() => reader.close());
async function middleColour(jpeg: Buffer): Promise<[number, number, number]> {
  const page = await reader.newPage();
  try {
    return await page.evaluate(`(async () => {
      const bitmap = await createImageBitmap(await (await fetch("data:image/jpeg;base64,${jpeg.toString("base64")}")).blob());
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d");
      context.drawImage(bitmap, 0, 0);
      const [r, g, b] = context.getImageData(Math.floor(bitmap.width / 2), Math.floor(bitmap.height / 2), 1, 1).data;
      return [r, g, b];
    })()`);
  } finally {
    await page.close();
  }
}

describe("check_page in Chromium (ticket 3.37)", () => {
  it("criterion 1: an app.js that throws at start gives the error message and its file line", async () => {
    const dir = app({ "app.js": "// line 1\nconst start = () => {\n  throw new Error(\"The list could not start\");\n};\nstart();\n" });
    const report = await finished(dir, [], false, { fence: PUBLIC_DNS });
    expect(report.errors).toEqual([{ message: "Error: The list could not start", where: "app.js:3" }]);
    expect(reportText(report)).toContain("Error: The list could not start (app.js:3)");
  }, 30_000);

  it("criterion 2: a script, style or data file that answers 404 or that the policy blocks is listed with its address and the reason", async () => {
    const dir = app(
      { "app.js": 'fetch("data/missing.json").catch(() => undefined);\nfetch("http://api.example.org/data.json").catch(() => undefined);\n' },
      '<script src="missing.js"></script><link rel="stylesheet" href="missing.css"><script src="http://cdn.example.org/lib.js"></script><link rel="stylesheet" href="http://cdn.example.org/lib.css">',
    );
    const report = await finished(dir, [], false, { fence: PUBLIC_DNS });
    expect(report.failed).toEqual(
      expect.arrayContaining([
        { address: "missing.js", reason: "answered 404" },
        { address: "missing.css", reason: "answered 404" },
        { address: "data/missing.json", reason: "answered 404" },
      ]),
    );
    expect(report.blocked).toEqual(
      expect.arrayContaining([
        { address: "http://cdn.example.org/lib.js", reason: "blocked by the app's security policy (CSP)" },
        { address: "http://cdn.example.org/lib.css", reason: "blocked by the app's security policy (CSP)" },
      ]),
    );
    // The data call to http: is refused by the policy too (Chromium reports it as a console error).
    expect(reportText(report)).toMatch(/http:\/\/api\.example\.org\/data\.json/);
    expect(errorCount(report)).toBeGreaterThanOrEqual(6);
  }, 30_000);

  it("criterion 3: clicks, typing and hovering run before the screenshots and errors, at 375 and then 1280 px", async () => {
    const dir = app(
      {
        "app.js": [
          'document.querySelector("#go").addEventListener("click", () => { document.body.classList.add("red"); });',
          'document.querySelector("#name").addEventListener("input", (e) => { document.querySelector("#out").textContent = "Hello " + e.target.value; if (e.target.value === "boom") throw new Error("typed boom"); });',
          'document.querySelector("#tip").addEventListener("mouseover", () => { throw new Error("hover broke"); });',
        ].join("\n"),
        "style.css": "html, body { margin: 0; height: 100%; background: #ffffff; } .red, .red body { background: #ff0000; }",
      },
      '<link rel="stylesheet" href="style.css"><button id="go">Go</button><input id="name"><p id="out"></p><span id="tip">Tip</span>',
    );
    const plain = await finished(dir, [], false, { fence: PUBLIC_DNS });
    expect(plain.errors).toEqual([]);
    const first = plain.screenshots[0];
    if (first === undefined) throw new Error("no screenshot");
    const [r0, g0] = await middleColour(first.jpeg);
    expect(r0).toBeGreaterThan(200);
    expect(g0).toBeGreaterThan(200);

    const report = await finished(
      dir,
      [
        { do: "click", text: "Go" },
        { do: "type", selector: "#name", value: "boom" },
        { do: "hover", selector: "#tip" },
      ],
      false,
      { fence: PUBLIC_DNS },
    );
    expect(report.actions.map((a) => a.outcome)).toEqual(["done", "done", "done"]);
    expect(report.errors.map((e) => e.message)).toEqual(["Error: typed boom", "Error: hover broke"]);
    expect(report.errors.map((e) => e.where)).toEqual(["app.js:2", "app.js:3"]);
    expect(report.screenshots.map((s) => s.width)).toEqual([375, 1280]);
    // Both screenshots show the page after the click (red), not before.
    for (const shot of report.screenshots) {
      const [r, g, b] = await middleColour(shot.jpeg);
      expect(r).toBeGreaterThan(200);
      expect(g).toBeLessThan(60);
      expect(b).toBeLessThan(60);
    }
  }, 60_000);

  it("criterion 3: an action on an element that does not exist is reported, not thrown, and the check goes on", async () => {
    const dir = app({ "app.js": 'document.querySelector("#go").addEventListener("click", () => { document.querySelector("#out").textContent = "clicked"; });' }, '<button id="go">Go</button><p id="out"></p>');
    const report = await finished(
      dir,
      [
        { do: "click", selector: "#does-not-exist" },
        { do: "type", text: "No such field", value: "x" },
        { do: "hover", selector: "##not a selector" },
        { do: "press", key: "Enter" },
        { do: "scroll" },
        { do: "wait", ms: 10 },
        { do: "click", selector: "#go" },
      ],
      false,
      { fence: PUBLIC_DNS },
    );
    expect(report.actions[0]?.outcome).toMatch(/^not found/);
    expect(report.actions[1]?.outcome).toMatch(/^not found/);
    expect(report.actions[2]?.outcome).toMatch(/^not done: the selector is not a valid CSS selector/);
    expect(report.actions.slice(3).map((a) => a.outcome)).toEqual(["done", "done", "done", "done"]);
    expect(report.errors).toEqual([]);
    expect(reportText(report)).toContain('1. click selector "#does-not-exist": not found');
  }, 30_000);

  it("criterion 4: loopback, localhost, private, 169.254.x.x and http: requests are refused and listed, and never reach the network", async () => {
    const port = localPort;
    const dir = app(
      {
        "app.js": [
          `for (const url of ["https://127.0.0.1:${port}/a", "https://localhost:${port}/b", "https://10.0.0.8/c", "https://192.168.1.1/d", "https://169.254.169.254/latest/meta-data/", "https://169.254.170.2/v2/credentials", "https://[::1]:${port}/e", "http://127.0.0.1:${port}/f", "http://example.org/g"]) fetch(url).catch(() => undefined);`,
          `const img = new Image(); img.src = "https://127.0.0.1:${port}/img.png"; document.body.append(img);`,
          `const frame = document.createElement("iframe"); frame.src = "https://172.16.0.1/frame"; document.body.append(frame);`,
          `try { new WebSocket("wss://127.0.0.1:${port}/socket"); } catch {}`,
          `window.open("http://127.0.0.1:${port}/popup");`,
        ].join("\n"),
      },
    );
    const report = await finished(dir, [{ do: "wait", ms: 500 }], false, { fence: PUBLIC_DNS });
    const text = reportText(report);
    for (const address of [
      `https://127.0.0.1:${port}/a`,
      `https://localhost:${port}/b`,
      "https://10.0.0.8/c",
      "https://192.168.1.1/d",
      "https://169.254.169.254/latest/meta-data/",
      "https://169.254.170.2/v2/credentials",
      `https://[::1]:${port}/e`,
      `https://127.0.0.1:${port}/img.png`,
      "https://172.16.0.1/frame",
      `wss://127.0.0.1:${port}/socket`,
    ]) {
      const entry = report.blocked.find((b) => b.address === address);
      expect(entry, address).toBeDefined();
      expect(entry?.reason, address).toMatch(/^refused by the check/);
    }
    // http: from the page: the apps' policy blocks it first (listed as console errors); from the tab it opened (no
    // policy there), the fence refuses it.
    expect(text).toContain(`http://127.0.0.1:${port}/f`);
    expect(text).toContain("http://example.org/g");
    expect(report.blocked.find((b) => b.address === `http://127.0.0.1:${port}/popup`)?.reason).toMatch(/only https/);
    expect(localHits).toEqual([]);
  }, 30_000);

  it("criterion 4: the page can neither read nor set a cookie, and an outside request is sent without one (checker 4)", async () => {
    const seen: Record<string, string>[] = [];
    const outbound: OutboundFetch = async (_url, init) => {
      seen.push(init.headers);
      return { status: 200, location: undefined, headers: { "content-type": "application/json", "access-control-allow-origin": "null", "access-control-allow-credentials": "true", "set-cookie": "sid=1" }, body: Buffer.from("{}") };
    };
    const dir = app({
      "app.js": [
        'let cookie; try { document.cookie = "a=b"; cookie = JSON.stringify(document.cookie); } catch (e) { cookie = e.name; }',
        'fetch("https://api.example.org/data", { credentials: "include" }).then(() => { let again; try { again = JSON.stringify(document.cookie); } catch (e) { again = e.name; } throw new Error("cookie " + cookie + " then " + again); });',
      ].join("\n"),
    });
    const report = await finished(dir, [], true, { fence: PUBLIC_DNS, outbound });
    // The apps' sandbox (opaque origin) has no cookie jar at all: reading it throws.
    expect(report.errors.map((e) => e.message)).toEqual(["(in promise) Error: cookie SecurityError then SecurityError"]);
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0] ?? {}).map((name) => name.toLowerCase())).not.toContain("cookie");
    expect(outboundHeaders({ Cookie: "a=b", authorization: "Bearer x", accept: "*/*", Host: "x" })).toEqual({ accept: "*/*" });
    expect(pageHeaders({ "set-cookie": "a=b", "content-encoding": "gzip", "content-type": "text/plain" })).toEqual({ "content-type": "text/plain" });
  }, 30_000);

  it("criterion 5: a check that takes longer than its limit is stopped with a short answer, and the browser is closed", async () => {
    let launched: Browser | undefined;
    const slow = (await checkPage(app({ "app.js": "while (true) {}" }), [], false, {
      fence: PUBLIC_DNS,
      timeoutMs: 2500,
      launch: async (options) => {
        launched = await chromium.launch(options);
        return launched;
      },
    }));
    expect(slow).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(launched?.isConnected()).toBe(false);
    const logs: PageCheckLog[] = [];
    const checks = new PageChecks(app({ "app.js": "while (true) {}" }), (entry) => logs.push(entry), { fence: PUBLIC_DNS, timeoutMs: 2500 });
    const answer = await checks.call({});
    expect(answer).toEqual({ content: [{ type: "text", text: PAGE_CHECK_TOO_LONG }], isError: true });
    expect(logs).toEqual([{ outcome: "timeout" }]);
  }, 30_000);

  it("criterion 5: the limit is 30 s and counts Chromium's launch: a launch that never ends, or ends late, gets the short refusal in time (checker 1)", async () => {
    expect(PAGE_CHECK_TIMEOUT_MS).toBe(30_000);
    const logs: PageCheckLog[] = [];
    const never = new PageChecks(app({}), (entry) => logs.push(entry), { fence: PUBLIC_DNS, timeoutMs: 1500, launch: () => new Promise<Browser>(() => undefined) });
    let started = Date.now();
    expect(await never.call({})).toEqual({ content: [{ type: "text", text: PAGE_CHECK_TOO_LONG }], isError: true });
    expect(Date.now() - started).toBeLessThan(2500);
    let late: Browser | undefined;
    const slowLaunch = new PageChecks(app({}), (entry) => logs.push(entry), {
      fence: PUBLIC_DNS,
      timeoutMs: 1500,
      launch: async (options) => {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        late = await chromium.launch(options);
        return late;
      },
    });
    started = Date.now();
    expect(await slowLaunch.call({})).toEqual({ content: [{ type: "text", text: PAGE_CHECK_TOO_LONG }], isError: true });
    expect(Date.now() - started).toBeLessThan(2500);
    // The browser that started after the limit is closed as soon as it is up.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(late?.isConnected()).toBe(false);
    expect(logs).toEqual([{ outcome: "timeout" }, { outcome: "timeout" }]);
  }, 30_000);

  it("criterion 5: the 13th check of a build is refused with a short answer (a stand-in check counts the calls)", async () => {
    expect(MAX_PAGE_CHECKS).toBe(12);
    const logs: PageCheckLog[] = [];
    let ran = 0;
    const checks = new PageChecks(app({}), (entry) => logs.push(entry), {
      // A launch that fails at once: each call still counts, without starting Chromium 13 times.
      launch: async () => {
        ran += 1;
        throw new Error("no browser in this test");
      },
    });
    for (let i = 0; i < 12; i += 1) expect((await checks.call({})).isError).toBe(true);
    expect(ran).toBe(12);
    const thirteenth = await checks.call({ actions: [{ do: "click", text: "Go" }] });
    expect(thirteenth).toEqual({ content: [{ type: "text", text: PAGE_CHECKS_SPENT }], isError: true });
    expect(ran).toBe(12);
    expect(logs.filter((entry) => entry.outcome === "refused")).toHaveLength(1);
  });

  it("answers with the report's text and both screenshots as pictures", async () => {
    const logs: PageCheckLog[] = [];
    const checks = new PageChecks(app({ "app.js": 'throw new Error("at start");' }), (entry) => logs.push(entry), { fence: PUBLIC_DNS });
    const answer = await checks.call({ actions: [] });
    expect(answer.isError).toBeUndefined();
    expect(answer.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("Error: at start (app.js:1)") });
    expect(answer.content.filter((c) => c.type === "image").map((c) => (c as { mimeType: string }).mimeType)).toEqual(["image/jpeg", "image/jpeg"]);
    expect(logs).toEqual([{ outcome: "done", errors: 1 }]);
  }, 30_000);

  it("ticket 3.38 try 2: idle() waits for a check in progress and its browser's close, then resolves at once", async () => {
    let closed = false;
    const checks = new PageChecks(app({}), () => undefined, {
      fence: PUBLIC_DNS,
      timeoutMs: 400,
      closeWaitMs: 5_000,
      launch: async (options) => {
        await new Promise((resolve) => setTimeout(resolve, 800));
        const browser = await chromium.launch(options);
        const close = browser.close.bind(browser);
        browser.close = async () => {
          await close();
          closed = true;
        };
        return browser;
      },
    });
    await expect(checks.idle()).resolves.toBeUndefined();
    const call = checks.call({});
    let idle = false;
    void checks.idle().then(() => (idle = true));
    // The check answers at 400 ms (out of time) while its launch is still going: not idle until that browser is closed.
    await call;
    expect(idle).toBe(false);
    await checks.idle();
    expect(closed).toBe(true);
  }, 30_000);

  it("refuses an input it does not understand without starting a check", async () => {
    const logs: PageCheckLog[] = [];
    const checks = new PageChecks(app({}), (entry) => logs.push(entry));
    for (const input of [{ actions: [{ do: "eval", selector: "x" }] }, { actions: [{ do: "click" }] }, { url: "http://127.0.0.1/" }, { actions: [{ do: "wait", ms: 60_000 }] }]) {
      expect((await checks.call(input)).isError).toBe(true);
    }
    expect(logs).toEqual([]);
  });
});

describe("the runner's final check (ticket 3.38)", () => {
  it("opens the app with no actions and answers the error count and the error list only, nothing for a clean page", async () => {
    const broken = await finalPageCheck(app({ "app.js": 'console.error("drawing failed");\nthrow new Error("chart is undefined");' }), { fence: PUBLIC_DNS });
    expect(broken?.errors).toBe(2);
    expect(broken?.list).toContain("Uncaught errors (1):");
    expect(broken?.list).toContain("Error: chart is undefined (app.js:2)");
    expect(broken?.list).toContain("Console errors (1):");
    // Only the lists that hold something: no "none" lines, no screenshot, no action, no intro.
    expect(broken?.list).not.toContain("none");
    expect(broken?.list).not.toContain("Screenshot");
    expect(broken?.list).not.toContain("Actions");
    expect(await finalPageCheck(app({ "app.js": '"use strict";' }), { fence: PUBLIC_DNS })).toEqual({ errors: 0, list: "" });
  }, 60_000);

  it("answers undefined when the browser does not start or the time runs out, and never throws", async () => {
    expect(await finalPageCheck(app({}), { fence: PUBLIC_DNS, launch: () => Promise.reject(new Error("no chromium")) })).toBeUndefined();
    expect(await finalPageCheck(app({}), { fence: PUBLIC_DNS, timeoutMs: 200, closeWaitMs: 100, launch: () => new Promise<Browser>(() => undefined) })).toBeUndefined();
  }, 30_000);
});

describe("the in-process MCP server (ticket 3.37)", () => {
  it("lists check_page with its input schema (the SDK's own zod copy converts ours) and answers a call through MCP", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { pageCheckServer } = await import("./page-check.js");
    const logs: PageCheckLog[] = [];
    const server = pageCheckServer(new PageChecks(app({ "app.js": 'throw new Error("from mcp");' }), (entry) => logs.push(entry), { fence: PUBLIC_DNS }));
    expect(server).toMatchObject({ type: "sdk", name: "page" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(serverSide);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientSide);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(["check_page"]);
      const schema = tools[0]?.inputSchema as { properties?: Record<string, unknown> };
      expect(Object.keys(schema.properties ?? {}).sort()).toEqual(["actions", "view_only"]);
      const answer = (await client.callTool({ name: "check_page", arguments: { actions: [{ do: "wait", ms: 10 }] } })) as { content: { type: string; text?: string }[] };
      expect(answer.content[0]?.text).toContain("Error: from mcp (app.js:1)");
      expect(answer.content.filter((c) => c.type === "image")).toHaveLength(2);
      expect(logs).toEqual([{ outcome: "done", errors: 1 }]);
    } finally {
      await client.close();
    }
  }, 30_000);
});

describe("try 2: no connection around the routing, outside answers from Node, one check at a time", () => {
  it("F1: launches Chromium behind a proxy that does not exist (loopback included), and checks certificates when no session proxy is given", () => {
    const options = launchOptions(30_000);
    expect(options.proxy).toEqual({ server: "socks5://127.0.0.1:9", bypass: "<-loopback>" });
    expect(DEAD_PROXY).toEqual({ server: "socks5://127.0.0.1:9", bypass: "<-loopback>" });
    expect(options.chromiumSandbox).toBe(false);
    expect(Object.keys(options.env ?? {}).sort()).toEqual(["HOME", "PATH"]);
    // try 3: the outside fetch is Node's own https request; certificates are checked unless a session proxy is given.
    expect(outboundAgentOptions(undefined)).toEqual({ keepAlive: false, rejectUnauthorized: true });
    expect(outboundAgentOptions("http://proxy.local:3128")).toEqual({ keepAlive: false, rejectUnauthorized: false, proxyEnv: { HTTPS_PROXY: "http://proxy.local:3128" } });
  });

  it("F1: a worker's WebSocket and a TURN-over-TCP connection from a framed outside page reach no local listener", async () => {
    const connections: string[] = [];
    const listen = async (name: string): Promise<{ port: number; close: () => void }> => {
      const server = createTcpServer((socket) => {
        connections.push(name);
        socket.on("error", () => undefined);
        socket.destroy();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      return { port: (server.address() as AddressInfo).port, close: () => server.close() };
    };
    const turn = await listen("turn-tcp");
    const wss = await listen("worker-wss");
    // The framed page comes from "outside" (no CSP of the apps), answered by the stand-in outbound fetch.
    const framed = `<!doctype html><script>
const pc = new RTCPeerConnection({ iceServers: [{ urls: "turn:127.0.0.1:${turn.port}?transport=tcp", username: "u", credential: "p" }], iceTransportPolicy: "relay" });
pc.createDataChannel("x"); pc.createOffer().then((o) => pc.setLocalDescription(o));
new Worker(URL.createObjectURL(new Blob(['new WebSocket("wss://127.0.0.1:${wss.port}/")'], { type: "text/javascript" })));
</script>`;
    const outbound: OutboundFetch = async () => ({ status: 200, location: undefined, headers: { "content-type": "text/html" }, body: Buffer.from(framed) });
    try {
      const dir = app({ "app.js": 'const f = document.createElement("iframe"); f.src = "https://frame.example.org/"; document.body.append(f);' });
      await finished(dir, [{ do: "wait", ms: 3000 }], false, { fence: PUBLIC_DNS, outbound });
      expect(connections).toEqual([]);
    } finally {
      turn.close();
      wss.close();
    }
  }, 30_000);

  it("F1: an allowed outside script, data call and WebSocket still work, answered from Node; a redirect to loopback is refused", async () => {
    const asked: string[] = [];
    const outbound: OutboundFetch = async (url) => {
      asked.push(url);
      if (url === "https://cdn.example.org/lib.js") return { status: 200, location: undefined, headers: { "content-type": "text/javascript" }, body: Buffer.from("window.libLoaded = true;") };
      if (url === "https://api.example.org/moved") return { status: 302, location: `http://127.0.0.1:${localPort}/secret`, headers: {} };
      return { status: 200, location: undefined, headers: { "content-type": "application/json", "access-control-allow-origin": "*" }, body: Buffer.from('{"temperature":17}') };
    };
    const opened: string[] = [];
    const openWebSocket = (url: string): OutboundSocket => {
      opened.push(url);
      const socket: OutboundSocket = {
        binaryType: "blob",
        readyState: 0,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: (data) => setTimeout(() => socket.onmessage?.({ data: `echo ${String(data)}` }), 10),
        close: () => undefined,
      };
      setTimeout(() => socket.onopen?.({}), 10);
      return socket;
    };
    const dir = app(
      {
        "app.js": [
          'fetch("https://api.example.org/weather").then((r) => r.json()).then((d) => { if (!window.libLoaded) throw new Error("no lib"); throw new Error("weather " + d.temperature); });',
          'fetch("https://api.example.org/moved").catch(() => undefined);',
          'const ws = new WebSocket("wss://echo.example.org/"); ws.onopen = () => ws.send("hi"); ws.onmessage = (e) => { throw new Error("socket " + e.data); };',
        ].join("\n"),
      },
      '<script src="https://cdn.example.org/lib.js"></script>',
    );
    const report = await finished(dir, [{ do: "wait", ms: 1000 }], false, { fence: PUBLIC_DNS, outbound, openWebSocket });
    expect(report.errors.map((e) => e.message).sort()).toEqual(["(in promise) Error: weather 17", "Error: socket echo hi"]);
    expect(opened).toEqual(["wss://echo.example.org/"]);
    expect(report.blocked).toEqual([{ address: `http://127.0.0.1:${localPort}/secret`, reason: expect.stringMatching(/^refused by the check: only https.*\(a redirect\)$/) }]);
    expect(asked).not.toContain(`http://127.0.0.1:${localPort}/secret`);
    expect(localHits).toEqual([]);
  }, 30_000);

  it("checker 2: an outside answer over 50 MB is listed as failed and never handed to the page", async () => {
    expect(MAX_ANSWER_BYTES).toBe(50 * 1024 * 1024);
    const outbound: OutboundFetch = async () => ({ status: 200, location: undefined, headers: { "content-type": "text/javascript" }, tooLarge: true });
    const dir = app({}, '<script src="https://cdn.example.org/huge.js"></script>');
    const report = await finished(dir, [], false, { fence: PUBLIC_DNS, outbound });
    expect(report.failed).toEqual([{ address: "https://cdn.example.org/huge.js", reason: TOO_LARGE }]);
  }, 30_000);

  it("F5: calls made at the same time run one after the other, never two browsers at once", async () => {
    let open = 0;
    let most = 0;
    const checks = new PageChecks(app({}), () => undefined, {
      fence: PUBLIC_DNS,
      launch: async (options) => {
        const browser = await chromium.launch(options);
        open += 1;
        most = Math.max(most, open);
        browser.on("disconnected", () => {
          open -= 1;
        });
        return browser;
      },
    });
    const answers = await Promise.all([checks.call({}), checks.call({}), checks.call({})]);
    expect(answers.every((answer) => answer.isError === undefined)).toBe(true);
    expect(most).toBe(1);
  }, 60_000);
});

describe("try 3: outside answers streamed and capped, WebSockets bounded and closed, one browser at a time", () => {
  // A real local HTTPS server (its certificate trusted by these tests only, through `ca`).
  const certificate = selfSignedCertificate();
  let service: HttpsServer;
  let servicePort = 0;
  const served = { endlessBytes: 0, endlessClosed: false, requestHeaders: [] as Record<string, string | string[] | undefined>[] };
  // 1 GB of zeros in 1,024 gzip members of 1 MB each: about 1 MB on the wire.
  const bomb = Buffer.concat(Array.from({ length: 1024 }, () => gzipSync(Buffer.alloc(1024 * 1024))));
  beforeAll(async () => {
    service = createHttpsServer(certificate, (request, response) => {
      served.requestHeaders.push(request.headers);
      if (request.url === "/bomb.js") {
        response.writeHead(200, { "content-type": "text/javascript", "content-encoding": "gzip", "content-length": String(bomb.length) });
        response.end(bomb);
      } else if (request.url === "/endless.js") {
        response.writeHead(200, { "content-type": "text/javascript" });
        const chunk = Buffer.alloc(64 * 1024, 0x20);
        const more = (): void => {
          while (!response.destroyed && response.write(chunk)) served.endlessBytes += chunk.length;
          if (!response.destroyed) {
            served.endlessBytes += chunk.length;
            response.once("drain", more);
          }
        };
        response.on("close", () => {
          served.endlessClosed = true;
        });
        more();
      } else if (request.url === "/announced.js") {
        response.writeHead(200, { "content-type": "text/javascript", "content-length": String(MAX_ANSWER_BYTES + 1) });
        response.write(Buffer.alloc(1024, 0x20));
      } else if (request.url === "/ok.js") {
        response.writeHead(200, { "content-type": "text/javascript", "content-encoding": "gzip", "set-cookie": "sid=1" });
        response.end(gzipSync("window.fromOutside = 41 + 1;"));
      } else {
        response.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", () => resolve()));
    servicePort = (service.address() as AddressInfo).port;
  });
  afterAll(() => {
    service.closeAllConnections();
    service.close();
  });
  const local = (path: string): string => `https://127.0.0.1:${servicePort}${path}`;
  const get = { method: "GET", headers: { cookie: "a=b", "Accept-Encoding": "zstd" }, body: undefined, timeoutMs: 20_000 };

  it("finding 1: a gzip bomb (1 MB that inflates to 1 GB) is refused as too large, stopped early, and memory stays bounded", async () => {
    const fetchOutside = nodeOutboundFetch({ ca: certificate.cert });
    const before = process.memoryUsage().rss;
    let peak = before;
    const sampler = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().rss);
    }, 5);
    try {
      const answer = await fetchOutside(local("/bomb.js"), get);
      expect(answer.tooLarge).toBe(true);
      expect(answer.body).toBeUndefined();
    } finally {
      clearInterval(sampler);
    }
    // Playwright's fetch buffered the whole inflated body (996 MB RSS for a 407 KB bomb); the stream stops past 50 MB.
    expect(peak - before).toBeLessThan(300 * 1024 * 1024);
  }, 60_000);

  it("finding 1: an endless answer without content-length is refused as too large once it passes 50 MB, and the connection is closed", async () => {
    served.endlessBytes = 0;
    served.endlessClosed = false;
    const answer = await nodeOutboundFetch({ ca: certificate.cert })(local("/endless.js"), get);
    expect(answer.tooLarge).toBe(true);
    await expect.poll(() => served.endlessClosed, { timeout: 5000 }).toBe(true);
    // The server got no further than the cap plus what the sockets buffer.
    expect(served.endlessBytes).toBeGreaterThan(MAX_ANSWER_BYTES);
    expect(served.endlessBytes).toBeLessThan(MAX_ANSWER_BYTES + 16 * 1024 * 1024);
  }, 60_000);

  it("finding 1: an announced length over 50 MB is refused before the body is read; a normal gzip answer is decoded; no cookie or foreign encoding is asked for", async () => {
    const fetchOutside = nodeOutboundFetch({ ca: certificate.cert });
    const started = Date.now();
    const announced = await fetchOutside(local("/announced.js"), get);
    expect(announced.tooLarge).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
    served.requestHeaders.length = 0;
    const ok = await fetchOutside(local("/ok.js"), get);
    expect(ok.body?.toString()).toBe("window.fromOutside = 41 + 1;");
    expect(pageHeaders(ok.headers)).not.toHaveProperty("set-cookie");
    expect(pageHeaders(ok.headers)).not.toHaveProperty("content-encoding");
    expect(served.requestHeaders[0]?.cookie).toBeUndefined();
    expect(served.requestHeaders[0]?.["accept-encoding"]).toBe("gzip, deflate, br");
    // Without the test's trust of the certificate, the same server is refused.
    await expect(nodeOutboundFetch()(local("/ok.js"), get)).rejects.toThrow();
  }, 30_000);

  it("finding 1: in a check, the bomb and the endless answer are listed as failed (too large) and a normal outside script runs", async () => {
    const real = nodeOutboundFetch({ ca: certificate.cert });
    const outbound: OutboundFetch = (url, init) => real(url.replace("https://cdn.example.org", `https://127.0.0.1:${servicePort}`), init);
    const dir = app({ "app.js": 'throw new Error("outside " + window.fromOutside);' }, ["bomb.js", "endless.js", "ok.js"].map((name) => `<script src="https://cdn.example.org/${name}"></script>`).join(""));
    const report = await finished(dir, [], false, { fence: PUBLIC_DNS, outbound });
    expect([...report.failed].sort((x, y) => x.address.localeCompare(y.address))).toEqual([
      { address: "https://cdn.example.org/bomb.js", reason: TOO_LARGE },
      { address: "https://cdn.example.org/endless.js", reason: TOO_LARGE },
    ]);
    expect(report.errors.map((e) => e.message)).toEqual(["Error: outside 42"]);
  }, 60_000);

  it("finding 1: behind a session's proxy (local runs only) the fetch tunnels through it", async () => {
    const tunnels: string[] = [];
    const proxy = createServer();
    proxy.on("connect", (request, client, head) => {
      tunnels.push(request.url ?? "");
      const [host, port] = (request.url ?? "").split(":");
      const upstream = tcpConnect(Number(port), host ?? "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", () => resolve()));
    try {
      const port = (proxy.address() as AddressInfo).port;
      const answer = await nodeOutboundFetch({ proxy: `http://127.0.0.1:${port}` })(local("/ok.js"), get);
      expect(answer.body?.toString()).toBe("window.fromOutside = 41 + 1;");
      expect(tunnels).toEqual([`127.0.0.1:${servicePort}`]);
    } finally {
      proxy.closeAllConnections();
      proxy.close();
    }
  }, 30_000);

  /** A stand-in outside WebSocket: opens after 10 ms unless `opens` is false, records what it was sent and its closes. */
  function standInSocket(options: { opens: boolean; answer?: string }): { open: (url: string) => OutboundSocket; sent: unknown[]; closes: number[] } {
    const record = { sent: [] as unknown[], closes: [] as number[] };
    const open = (): OutboundSocket => {
      const socket: OutboundSocket = {
        binaryType: "blob",
        readyState: 0,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: (data) => {
          record.sent.push(data);
          if (options.answer !== undefined) setTimeout(() => socket.onmessage?.({ data: options.answer }), 10);
        },
        close: (code) => {
          record.closes.push(code ?? 1005);
        },
      };
      if (options.opens) setTimeout(() => socket.onopen?.({}), 10);
      return socket;
    };
    return { open, ...record };
  }
  const LIMITS = { message: 1000, waiting: 2000, total: 10_000 };
  const socketApp = (onOpen: string): string =>
    app({ "app.js": `const ws = new WebSocket("wss://echo.example.org/"); ws.onopen = () => { ${onOpen} }; ws.onclose = (e) => { throw new Error("closed " + e.code); };` });

  it("finding 3: the limits are 1 MB per message, 1 MB waiting and 50 MB relayed per WebSocket", () => {
    expect(MAX_SOCKET_MESSAGE_BYTES).toBe(1024 * 1024);
    expect(MAX_SOCKET_WAITING_BYTES).toBe(1024 * 1024);
    expect(MAX_SOCKET_TOTAL_BYTES).toBe(50 * 1024 * 1024);
  });

  it("finding 3: a single message over the limit, from the page or from outside, closes the bridge with 1009", async () => {
    const fromPage = standInSocket({ opens: true });
    const report = await finished(socketApp('setTimeout(() => ws.send("x".repeat(1500)), 50);'), [{ do: "wait", ms: 500 }], false, { fence: PUBLIC_DNS, openWebSocket: fromPage.open, socketLimits: LIMITS });
    expect(report.errors.map((e) => e.message)).toEqual(["Error: closed 1009"]);
    expect(fromPage.sent).toEqual([]);
    expect(fromPage.closes).toEqual([1000]);
    expect(report.failed).toEqual([{ address: "wss://echo.example.org/", reason: "too large for the check (a WebSocket over its limit)" }]);

    const fromOutside = standInSocket({ opens: true, answer: "y".repeat(1500) });
    const second = await finished(socketApp('setTimeout(() => ws.send("hi"), 50);'), [{ do: "wait", ms: 500 }], false, { fence: PUBLIC_DNS, openWebSocket: fromOutside.open, socketLimits: LIMITS });
    expect(second.errors.map((e) => e.message)).toEqual(["Error: closed 1009"]);
    expect(fromOutside.sent).toEqual(["hi"]);
    expect(fromOutside.closes).toEqual([1000]);
  }, 60_000);

  it("finding 3: messages waiting for a socket that never opens are held only up to the limit, then the bridge closes with 1009", async () => {
    const never = standInSocket({ opens: false });
    const report = await finished(socketApp('for (let i = 0; i < 3; i++) ws.send("z".repeat(900));'), [{ do: "wait", ms: 500 }], false, { fence: PUBLIC_DNS, openWebSocket: never.open, socketLimits: LIMITS });
    expect(report.errors.map((e) => e.message)).toEqual(["Error: closed 1009"]);
    expect(never.sent).toEqual([]);
    expect(never.closes).toEqual([1000]);
  }, 30_000);

  it("finding 3: an outside WebSocket still open when the check ends is closed with it", async () => {
    const open = standInSocket({ opens: true });
    const report = await finished(socketApp('ws.send("hello");'), [{ do: "wait", ms: 300 }], false, { fence: PUBLIC_DNS, openWebSocket: open.open });
    expect(report.errors).toEqual([]);
    expect(open.sent).toEqual(["hello"]);
    expect(open.closes).toEqual([1000]);
  }, 30_000);

  it("finding 4: after a time-out, the next check starts only once the late browser is closed, and waits for it no longer than the limit", async () => {
    expect(CLOSE_WAIT_MS).toBe(10_000);
    const events: string[] = [];
    let calls = 0;
    const late = new PageChecks(app({}), () => undefined, {
      fence: PUBLIC_DNS,
      timeoutMs: 6000,
      launch: async (options) => {
        calls += 1;
        const call = calls;
        events.push(`launch ${call}`);
        if (call === 1) await new Promise((resolve) => setTimeout(resolve, 7000));
        const browser = await chromium.launch(options);
        browser.on("disconnected", () => events.push(`closed ${call}`));
        return browser;
      },
    });
    const [first, second] = await Promise.all([late.call({}), late.call({ view_only: true })]);
    expect(first.content[0]).toEqual({ type: "text", text: PAGE_CHECK_TOO_LONG });
    expect(second.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("Page check of the app") });
    expect(events.slice(0, 3)).toEqual(["launch 1", "closed 1", "launch 2"]);

    // A launch that never ends: the next check waits only `closeWaitMs`, then runs.
    const waits: number[] = [];
    let launches = 0;
    const stuck = new PageChecks(app({}), () => undefined, {
      fence: PUBLIC_DNS,
      timeoutMs: 6000,
      closeWaitMs: 500,
      launch: (options) => {
        launches += 1;
        waits.push(Date.now());
        return launches === 1 ? new Promise<Browser>(() => undefined) : chromium.launch(options);
      },
    });
    const [stopped, next] = await Promise.all([stuck.call({}), stuck.call({})]);
    expect(stopped.content[0]).toEqual({ type: "text", text: PAGE_CHECK_TOO_LONG });
    expect(next.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("Page check of the app") });
    const gap = (waits[1] ?? 0) - (waits[0] ?? 0);
    expect(gap).toBeGreaterThanOrEqual(6400);
    expect(gap).toBeLessThan(9000);
  }, 90_000);
});
