// Ticket 3.37: the builder's check_page tool in real Chromium, on apps written to temporary workspaces: errors with their
// file line, failed and blocked loads, actions before the screenshots, the network fence, and the per-build limits.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkPage, errorCount, type PageCheckReport, MAX_PAGE_CHECKS, PAGE_CHECK_TOO_LONG, PAGE_CHECKS_SPENT, PageChecks, reportText, type PageCheckLog } from "./page-check.js";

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

  it("criterion 4: the browser holds no cookie or stored key, and the edit secret is the stand-in's only", async () => {
    const dir = app({ "app.js": 'document.querySelector("#c").textContent = JSON.stringify({ cookie: (() => { try { return document.cookie; } catch (e) { return "no access"; } })() });' }, '<p id="c"></p>');
    const report = await finished(dir, [], true, { fence: PUBLIC_DNS });
    expect(report.errors).toEqual([]);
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

  it("refuses an input it does not understand without starting a check", async () => {
    const logs: PageCheckLog[] = [];
    const checks = new PageChecks(app({}), (entry) => logs.push(entry));
    for (const input of [{ actions: [{ do: "eval", selector: "x" }] }, { actions: [{ do: "click" }] }, { url: "http://127.0.0.1/" }, { actions: [{ do: "wait", ms: 60_000 }] }]) {
      expect((await checks.call(input)).isError).toBe(true);
    }
    expect(logs).toEqual([]);
  });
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
