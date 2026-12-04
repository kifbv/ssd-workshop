/**
 * Ticket 3.37: `check_page`, the builder's look at its own page. An in-process tool (the Claude Agent SDK's
 * `createSdkMcpServer`) that opens the workspace's app in headless Chromium, the same way the build eval does: the files
 * under the apps' CSP and sandbox on a stand-in workshop (data, media, AI and the edit link, ./workshop-stand-in.ts,
 * answered by Playwright's routing: no server, no port), the platform's current workshop-data.js. It runs the actions the
 * builder asks for (click, type, hover, press, scroll, wait) at 375 px, then answers with uncaught errors (message and
 * file:line), console errors, failed and blocked requests (address and reason) and screenshots at 375 and 1280 px.
 *
 * Security (phase 3e, Franck's answer 2): Chromium itself reaches no network at all: it is launched with a proxy that
 * does not exist (`DEAD_PROXY`, loopback included), so a connection that skips Playwright's routing (a worker's
 * WebSocket, WebRTC's TURN over TCP: found by try 1's security review) has nowhere to go. Every request it makes is
 * routed: the app's own origin answered by the stand-in, anything else asked of the fence (./page-fence.ts: https on the
 * public internet) and, when allowed, fetched from Node (`nodeOutboundFetch`: a streaming `node:https` request, redirects
 * off, each one checked, wire and decoded bytes counted and the request torn down past MAX_ANSWER_BYTES, certificates
 * checked) and handed to the page. Allowed WebSockets are bridged the same way, through Node's own WebSocket, with
 * per-socket limits (1009), and closed with the check. Chromium gets an empty profile (no cookie, key or token), an environment of PATH and
 * a home folder only, WebRTC without UDP, service workers blocked, and new tabs are closed. Checks run one at a time
 * (the next waits up to CLOSE_WAIT_MS for a stopped check's browser to close). It runs as the task's user
 * (`node` in the image) with `chromiumSandbox: false` (Fargate allows no sandbox: accepted risk). A check stops after
 * PAGE_CHECK_TIMEOUT_MS, launch included, and a build gets at most MAX_PAGE_CHECKS.
 *
 * Nothing here logs: the runner records only how many checks ran and how many errors each found (`PageCheckLog`).
 */
import { existsSync, readFileSync } from "node:fs";
import type { ClientRequest, IncomingHttpHeaders, IncomingMessage } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest, type AgentOptions } from "node:https";
import type { Transform } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { chromium, type Browser, type BrowserContext, type LaunchOptions, type Locator, type Page, type Request } from "playwright-core";
import { z } from "zod";
import { readAppFolder, type AppFile } from "../api/build/check.js";
import { withPlatformDataClient } from "../api/deploy/deploy.js";
import { isServerPath } from "../api/app-server/package.js";
import { PAGE_ACTION_KINDS, PAGE_CHECK_SERVER, PAGE_CHECK_TOOL_NAME, parsePageCheckInput, type PageAction, MAX_PAGE_ACTIONS, MAX_WAIT_MS } from "./page-actions.js";
import { fenceRequest, fetchThroughFence, type FenceOptions } from "./page-fence.js";
import { routeWorkshop, type StandInWorkshop } from "./workshop-stand-in.js";

/** At most this many checks in one build (the brief); a later call gets PAGE_CHECKS_SPENT. */
export const MAX_PAGE_CHECKS = 12;
/** A check stops after this long, Chromium's launch included (the brief). */
export const PAGE_CHECK_TIMEOUT_MS = 30_000;
/** An outside answer larger than this is not handed to the page (listed as failed): 50 MB. */
export const MAX_ANSWER_BYTES = 50 * 1024 * 1024;
/** Chromium's only proxy: nothing listens on port 9 (discard), and loopback is not bypassed (`<-loopback>`). */
export const DEAD_PROXY = { server: "socks5://127.0.0.1:9", bypass: "<-loopback>" } as const;
export const TOO_LARGE = `too large for the check (over ${MAX_ANSWER_BYTES / 1024 / 1024} MB)`;
export const PHONE_VIEWPORT = { width: 375, height: 740 } as const;
export const DESKTOP_VIEWPORT = { width: 1280, height: 800 } as const;
/** Each list in the answer shows at most this many entries (and says how many more there were). */
export const MAX_LISTED = 20;
const MAX_ADDRESS = 200;
const MAX_MESSAGE = 300;
/** How long one action may look for its element and act on it. */
const ACTION_TIMEOUT_MS = 3000;
/** How long the page may settle after it loads, and after each action. */
const SETTLE_MS = 300;
const NETWORK_IDLE_MS = 3000;

/** The stand-in workshop the check opens the app on (never resolved: routed by Playwright). */
export const CHECK_WORKSHOP: StandInWorkshop = { origin: "https://workshop.test", nickname: "my-app", writer: "app-builder" };
/** The edit secret of the check's stand-in (not a real one: the stand-in only compares it). */
const CHECK_TOKEN = Buffer.alloc(32, 7).toString("base64url");

export const PAGE_CHECKS_SPENT = `This build has used its ${MAX_PAGE_CHECKS} page checks; carry on with what you know.`;
export const PAGE_CHECK_TOO_LONG = `The page check took longer than ${PAGE_CHECK_TIMEOUT_MS / 1000} s and was stopped, so it saw nothing. Carry on; ask for fewer actions or shorter waits if you check again.`;
export const PAGE_CHECK_FAILED = "The page check could not run (the browser did not start). Carry on with what you know.";
export const SERVER_NOT_RUN = "Server code is not run in the check.";

/** What one check found. Addresses are the workspace path for the app's own files, else the address (cut). */
export interface PageCheckReport {
  viewOnly: boolean;
  actions: { action: string; outcome: string }[];
  errors: { message: string; where?: string }[];
  consoleErrors: { message: string; where?: string }[];
  failed: { address: string; reason: string }[];
  blocked: { address: string; reason: string }[];
  /** Server calls answered "not run in the check", and tabs the page opened (closed). */
  notes: string[];
  screenshots: { width: number; jpeg: Buffer }[];
}

/** What the runner may log about one call: never page text, addresses, typed values or pictures. */
/** A WebSocket message (either way) larger than this closes the bridge with 1009 (try 3). */
export const MAX_SOCKET_MESSAGE_BYTES = 1024 * 1024;
/** The messages a page sends before the outside socket opens are held up to this many bytes, then the bridge closes (1009). */
export const MAX_SOCKET_WAITING_BYTES = 1024 * 1024;
/** One bridged WebSocket relays at most this many bytes, both ways together, then closes (1009). */
export const MAX_SOCKET_TOTAL_BYTES = MAX_ANSWER_BYTES;
/** After a check that ran out of time, the next waits at most this long for its browser to finish closing (try 3). */
export const CLOSE_WAIT_MS = 10_000;
export type PageCheckLog = { outcome: "done"; errors: number } | { outcome: "timeout" } | { outcome: "refused" } | { outcome: "error" };

/** Errors one report counts (uncaught, console, failed and blocked requests); actions not done are not errors. */
export const errorCount = (report: PageCheckReport): number => report.errors.length + report.consoleErrors.length + report.failed.length + report.blocked.length;

/** One outside answer as the page check fetched it (redirects not followed); `body` is absent for TOO_LARGE ones. */
export interface OutboundAnswer {
  status: number;
  location: string | undefined;
  headers: Record<string, string>;
  body?: Buffer;
  tooLarge?: true;
}

/** Fetches one outside address for the page, from Node, never following a redirect. */
export type OutboundFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: Buffer | undefined; timeoutMs: number; signal?: AbortSignal },
) => Promise<OutboundAnswer>;

/** What the WebSocket bridge needs of an outside socket (Node's own WebSocket by default). */
export interface OutboundSocket {
  binaryType: string;
  readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string | Buffer): void;
  close(code?: number, reason?: string): void;
}

export interface PageCheckDeps {
  /** Launches Chromium (tests may pass their own launch through it; the options always hold DEAD_PROXY). */
  launch?: (options: LaunchOptions) => Promise<Browser>;
  /** The fence's resolver and blocked ports (the local Bedrock proxy's). */
  fence?: FenceOptions;
  /** Local runs behind a session's HTTPS proxy only (the eval): Node's outside fetches go through it. Never in the builder task. */
  proxy?: string;
  /** Fetches allowed outside addresses (default: a streaming `node:https` request, `nodeOutboundFetch`). */
  outbound?: OutboundFetch;
  /** Opens an allowed outside WebSocket (default: Node's own WebSocket). */
  openWebSocket?: (url: string) => OutboundSocket;
  /** Tests only: smaller WebSocket limits (default: the MAX_SOCKET_* constants). */
  socketLimits?: { message: number; waiting: number; total: number };
  /** Tests only: how long the next check waits for a stopped check's browser to close (default: CLOSE_WAIT_MS). */
  closeWaitMs?: number;
  /** The platform's current workshop-data.js (default: platformDataClient()). */
  dataClient?: Uint8Array;
  timeoutMs?: number;
}

/**
 * The platform's current workshop-data.js: next to the bundle in the builder's image (/app/workshop-data.js, copied by the
 * Dockerfile), or the template's in the repository. Undefined when neither is there (the folder's own copy is served).
 */
export function platformDataClient(): Uint8Array | undefined {
  for (const candidate of [new URL("./workshop-data.js", import.meta.url), new URL("../../templates/basic/workshop-data.js", import.meta.url)]) {
    const path = fileURLToPath(candidate);
    if (existsSync(path)) return readFileSync(path);
  }
  return undefined;
}

/** Chromium's launch options (exported for the test that pins them). */
export function launchOptions(timeoutMs: number): LaunchOptions {
  return {
    headless: true,
    // Fargate gives Chromium no sandbox of its own (accepted risk, phase 3e answer 2); the task runs it as `node`.
    chromiumSandbox: false,
    timeout: timeoutMs,
    // No credential endpoint, token or proxy variable reaches the browser.
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir() },
    // Chromium reaches nothing by itself: every request is routed and answered from Node (try 2, finding F1).
    proxy: { ...DEAD_PROXY },
    // No UDP outside a proxy: WebRTC cannot reach the task's network around the fence.
    args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--webrtc-ip-handling-policy=disable_non_proxied_udp", "--disable-features=Prerender2,NoStatePrefetch"],
  };
}

/**
 * The Node-side agent that fetches outside addresses: certificates are checked, except behind a session's proxy (local
 * runs only), which re-signs HTTPS with its own authority. No keep-alive, no cookie jar (Node keeps none).
 */
export function outboundAgentOptions(proxy: string | undefined): AgentOptions {
  return proxy === undefined
    ? { keepAlive: false, rejectUnauthorized: true }
    : ({ keepAlive: false, rejectUnauthorized: false, proxyEnv: { HTTPS_PROXY: proxy } } as AgentOptions);
}

/** Request headers the page's request is fetched with: never a cookie, nor the ones the fetch sets itself. */
export function outboundHeaders(headers: Record<string, string>): Record<string, string> {
  const dropped = new Set(["cookie", "cookie2", "host", "content-length", "connection", "proxy-authorization", "authorization", "transfer-encoding", "accept-encoding"]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !dropped.has(name.toLowerCase())));
}

/** Answer headers handed to the page: the body is already decoded and whole, and no cookie is set. */
export function pageHeaders(headers: Record<string, string>): Record<string, string> {
  const dropped = new Set(["content-encoding", "content-length", "transfer-encoding", "set-cookie", "set-cookie2", "connection"]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !dropped.has(name.toLowerCase())));
}

/** The encodings the outside fetch asks for and decodes itself (counting the decoded bytes too). */
const ACCEPTED_ENCODINGS = "gzip, deflate, br";

function decoderFor(encoding: string): Transform | undefined | "unknown" {
  if (encoding === "" || encoding === "identity") return undefined;
  if (encoding === "gzip" || encoding === "x-gzip") return createGunzip();
  if (encoding === "deflate") return createInflate();
  if (encoding === "br") return createBrotliDecompress();
  return "unknown";
}

const headerRecord = (headers: IncomingHttpHeaders): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).flatMap(([name, value]) => (value === undefined ? [] : [[name, Array.isArray(value) ? value.join(", ") : value]])));

/**
 * The default OutboundFetch (try 3, both reviewers' memory finding): one streaming `node:https` request per answer, never
 * following a redirect. An answer whose announced length is over `maxBytes` is refused unread; otherwise the bytes on
 * the wire AND the bytes after decoding (gzip, deflate, br, by zlib streams) are counted as they arrive, and the request
 * is torn down the moment either passes `maxBytes`, so a gzip bomb or an endless answer never sits in memory.
 * `ca` is for tests only (trust of a local certificate).
 */
export function nodeOutboundFetch(options: { proxy?: string; ca?: string; maxBytes?: number } = {}): OutboundFetch {
  const maxBytes = options.maxBytes ?? MAX_ANSWER_BYTES;
  const agentOptions = { ...outboundAgentOptions(options.proxy), ...(options.ca === undefined ? {} : { ca: options.ca }) };
  return (url, init) =>
    new Promise<OutboundAnswer>((resolve, reject) => {
      const agent = new HttpsAgent(agentOptions);
      let settled = false;
      let request: ClientRequest | undefined;
      let response: IncomingMessage | undefined;
      let decoder: Transform | undefined;
      const finish = (outcome: { answer: OutboundAnswer } | { error: Error }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        init.signal?.removeEventListener("abort", onAbort);
        decoder?.destroy();
        response?.destroy();
        request?.destroy();
        agent.destroy();
        if ("answer" in outcome) resolve(outcome.answer);
        else reject(outcome.error);
      };
      const timer = setTimeout(() => finish({ error: new Error("no answer in time") }), init.timeoutMs);
      const onAbort = (): void => finish({ error: new Error("the check ended") });
      if (init.signal?.aborted) return onAbort();
      init.signal?.addEventListener("abort", onAbort, { once: true });
      // The page's own accept-encoding is replaced: only encodings the check decodes (and counts) are asked for.
      const headers = { ...outboundHeaders(init.headers), "accept-encoding": ACCEPTED_ENCODINGS };
      try {
        request = httpsRequest(url, { method: init.method, headers, agent });
      } catch (error) {
        return finish({ error: error instanceof Error ? error : new Error("the request could not be made") });
      }
      request.on("error", (error) => finish({ error }));
      request.on("response", (answer) => {
        response = answer;
        const status = answer.statusCode ?? 502;
        const answerHeaders = headerRecord(answer.headers);
        const base = { status, location: answerHeaders.location, headers: answerHeaders };
        const tooLarge = (): void => finish({ answer: { ...base, tooLarge: true } });
        // A redirect's own body is never handed on (the fence checks its location first).
        if (status >= 300 && status < 400 && base.location !== undefined) return finish({ answer: { ...base, body: Buffer.alloc(0) } });
        const announced = Number(answerHeaders["content-length"]);
        if (Number.isFinite(announced) && announced > maxBytes) return tooLarge();
        const chosen = decoderFor((answerHeaders["content-encoding"] ?? "").trim().toLowerCase());
        if (chosen === "unknown") return finish({ error: new Error("an answer encoding the check does not read") });
        decoder = chosen;
        const chunks: Buffer[] = [];
        let wire = 0;
        let decoded = 0;
        const keep = (chunk: Buffer): void => {
          decoded += chunk.length;
          if (decoded > maxBytes) return tooLarge();
          chunks.push(chunk);
        };
        const done = (): void => finish({ answer: { ...base, body: Buffer.concat(chunks) } });
        if (decoder !== undefined) {
          decoder.on("data", (chunk: Buffer) => keep(chunk));
          decoder.on("end", done);
          decoder.on("error", (error) => finish({ error }));
        }
        answer.on("data", (chunk: Buffer) => {
          if (settled) return;
          wire += chunk.length;
          if (wire > maxBytes) return tooLarge();
          if (decoder === undefined) keep(chunk);
          else decoder.write(chunk);
        });
        answer.on("end", () => {
          if (decoder === undefined) done();
          else decoder.end();
        });
        answer.on("error", (error) => finish({ error }));
        answer.on("aborted", () => finish({ error: new Error("the answer was cut off") }));
      });
      if (init.body !== undefined && init.body.length > 0) request.end(init.body);
      else request.end();
    });
}

/** Node's own WebSocket (Node 22), certificates checked, no redirects (WebSockets never follow one). */
const nodeWebSocket = (url: string): OutboundSocket => new WebSocket(url) as unknown as OutboundSocket;

/** The app's files as the deployer would publish them: without server code, with the platform's workshop-data.js. */
async function servedFiles(workspace: string, dataClient: Uint8Array | undefined): Promise<AppFile[]> {
  const files = (await readAppFolder(workspace)).filter((file) => file.kind === "file" && !isServerPath(file.path));
  return dataClient === undefined ? files : withPlatformDataClient(files, dataClient);
}

const cut = (text: string, max: number): string => {
  const chars = Array.from(text.replace(/[\r\n]+/g, " ").trim());
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
};

/** The workspace path for the app's own files (`app.js`), else the address, cut. */
function addressOf(url: string): string {
  const own = `${CHECK_WORKSHOP.origin}/apps/${CHECK_WORKSHOP.nickname}/`;
  if (url.startsWith(own)) return url.slice(own.length).split(/[?#]/)[0] || "index.html";
  return cut(url, MAX_ADDRESS);
}

/** `app.js:12` (1-based line) for a place in the app's own files or elsewhere; undefined when there is no address. */
function placeOf(url: string | undefined, zeroBasedLine: number | undefined): string | undefined {
  if (url === undefined || url === "") return undefined;
  return zeroBasedLine === undefined ? addressOf(url) : `${addressOf(url)}:${zeroBasedLine + 1}`;
}

/** Chromium's reason for a failed request, in plain words. */
function failureReason(errorText: string): string {
  if (errorText === "csp" || errorText.includes("BLOCKED_BY_CSP")) return "blocked by the app's security policy (CSP)";
  if (errorText.includes("BLOCKED_BY_ORB") || errorText.includes("BLOCKED_BY_RESPONSE")) return `blocked by the browser (${errorText}): the answer is not usable from this page`;
  if (errorText === "net::ERR_FAILED") return "failed (net::ERR_FAILED: often a service that does not allow browsers to read it, CORS)";
  return `failed (${errorText})`;
}

/** Playwright's injected "block service workers" script fails in the apps' sandbox (no allow-same-origin): not the app's. */
const SANDBOX_SERVICE_WORKER_NOISE = "Service worker is disabled because the context is sandboxed";

const describeAction = (action: PageAction): string => {
  const target = action.selector !== undefined ? `selector ${JSON.stringify(action.selector)}` : action.text !== undefined ? `text ${JSON.stringify(action.text)}` : "";
  const extra = action.do === "type" ? ` value ${JSON.stringify(action.value ?? "")}` : action.do === "press" ? ` key ${action.key ?? ""}` : action.do === "wait" ? ` ${action.ms ?? 0} ms` : "";
  return cut(`${action.do}${target === "" ? "" : ` ${target}`}${extra}`, 200);
};

/** Runs one action; never throws: a missing element or a failure is its outcome. */
async function runAction(page: Page, action: PageAction): Promise<string> {
  if (action.do === "wait") {
    await page.waitForTimeout(Math.min(action.ms ?? 0, MAX_WAIT_MS));
    return "done";
  }
  let target: Locator | undefined;
  if (action.selector !== undefined || action.text !== undefined) {
    const all = action.selector !== undefined ? page.locator(action.selector) : page.getByText(action.text ?? "");
    let count: number;
    try {
      count = await all.count();
    } catch {
      return "not done: the selector is not a valid CSS selector";
    }
    if (count === 0) return "not found: no element matches it on the page";
    target = all.first();
  }
  try {
    const options = { timeout: ACTION_TIMEOUT_MS };
    if (action.do === "click") await target?.click(options);
    else if (action.do === "hover") await target?.hover(options);
    else if (action.do === "type") await target?.fill(action.value ?? "", options);
    else if (action.do === "press") await (target === undefined ? page.keyboard.press(action.key ?? "") : target.press(action.key ?? "", options));
    else if (action.do === "scroll") await (target === undefined ? page.mouse.wheel(0, PHONE_VIEWPORT.height) : target.scrollIntoViewIfNeeded(options));
    await page.waitForTimeout(SETTLE_MS);
    return "done";
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] ?? "" : "";
    if (/Timeout/i.test(message)) return "not done: the element is there but could not be used within 3 s (hidden, covered or disabled)";
    return `not done: ${cut(message, 160)}`;
  }
}

/** Watches one page: uncaught errors (with the DevTools protocol, for 1-based lines), console errors and requests. */
async function watch(context: BrowserContext, page: Page, report: PageCheckReport, refused: WeakSet<Request>): Promise<void> {
  const devtools = await context.newCDPSession(page);
  devtools.on("Runtime.exceptionThrown", (event) => {
    const details = event.exceptionDetails;
    const description = details.exception?.description ?? details.text;
    const message = cut((description.split("\n")[0] ?? "").replace(/^Uncaught /, ""), MAX_MESSAGE);
    if (message.includes(SANDBOX_SERVICE_WORKER_NOISE)) return;
    const frame = details.stackTrace?.callFrames.find((f) => f.url !== "");
    const where = frame !== undefined ? placeOf(frame.url, frame.lineNumber) : placeOf(details.url, details.lineNumber);
    report.errors.push(where === undefined ? { message } : { message, where });
  });
  await devtools.send("Runtime.enable");
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const text = message.text();
    // A failed load is listed with its address and status under failed requests.
    if (text.startsWith("Failed to load resource:")) return;
    // The app showing the check's own "not run" answer (error.message of a server call) is not the app's error.
    if (text.includes(SERVER_NOT_RUN)) return;
    const location = message.location();
    const where = placeOf(location.url, location.url === "" ? undefined : location.lineNumber);
    report.consoleErrors.push(where === undefined ? { message: cut(text, MAX_MESSAGE) } : { message: cut(text, MAX_MESSAGE), where });
  });
  const answeredBadly = new WeakSet<Request>();
  const serverCall = `${CHECK_WORKSHOP.origin}/api/apps/${CHECK_WORKSHOP.nickname}/server`;
  page.on("response", (response) => {
    // The check's own "not run" answer to server calls is a note, not the app's error.
    if (response.status() < 400 || response.url().startsWith(serverCall)) return;
    answeredBadly.add(response.request());
    report.failed.push({ address: addressOf(response.url()), reason: `answered ${response.status()}` });
  });
  page.on("requestfailed", (request) => {
    if (refused.has(request) || answeredBadly.has(request)) return;
    const errorText = request.failure()?.errorText ?? "failed";
    const entry = { address: addressOf(request.url()), reason: failureReason(errorText) };
    if (entry.reason.startsWith("blocked")) report.blocked.push(entry);
    else report.failed.push(entry);
  });
}

/**
 * One check of the app in `workspace`. Resolves `undefined` when it ran out of time (the browser is closed), and throws
 * only when Chromium does not start.
 */
export async function checkPage(workspace: string, actions: readonly PageAction[], viewOnly: boolean, deps: PageCheckDeps = {}): Promise<PageCheckReport | undefined> {
  return await startPageCheck(workspace, actions, viewOnly, deps).result;
}

/** A started check: its answer, and when everything it opened is closed (later than the answer after a time-out). */
export interface StartedPageCheck {
  result: Promise<PageCheckReport | undefined>;
  /** Resolves once the browser is closed, even one whose launch finished after the time ran out; never rejects. */
  closed: Promise<void>;
}

const byteSize = (data: unknown): number =>
  typeof data === "string" ? Buffer.byteLength(data) : data instanceof ArrayBuffer ? data.byteLength : ArrayBuffer.isView(data) ? data.byteLength : 0;

export function startPageCheck(workspace: string, actions: readonly PageAction[], viewOnly: boolean, deps: PageCheckDeps = {}): StartedPageCheck {
  const timeoutMs = deps.timeoutMs ?? PAGE_CHECK_TIMEOUT_MS;
  const socketLimits = deps.socketLimits ?? { message: MAX_SOCKET_MESSAGE_BYTES, waiting: MAX_SOCKET_WAITING_BYTES, total: MAX_SOCKET_TOTAL_BYTES };
  let browser: Browser | undefined;
  // Ends every outside fetch still running when the check ends, and every bridged WebSocket's outside end.
  const outboundStop = new AbortController();
  /** How to close each bridged WebSocket's outside end still open. */
  const upstreams = new Set<() => void>();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeUp = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      stopped = true;
      resolve(undefined);
    }, timeoutMs);
  });
  const run = async (): Promise<PageCheckReport> => {
    const launch = deps.launch ?? ((options) => chromium.launch(options));
    const launched = await launch(launchOptions(timeoutMs));
    browser = launched;
    if (stopped) throw new Error("stopped");
    const report: PageCheckReport = { viewOnly, actions: [], errors: [], consoleErrors: [], failed: [], blocked: [], notes: [], screenshots: [] };
    const files = await servedFiles(workspace, deps.dataClient ?? platformDataClient());
    const context = await launched.newContext({
      viewport: { ...PHONE_VIEWPORT },
      serviceWorkers: "block",
      acceptDownloads: false,
      // Chromium fetches nothing itself (every answer comes from Node), and never ignores a certificate.
      ignoreHTTPSErrors: false,
    });
    const fetchOutside = deps.outbound ?? nodeOutboundFetch(deps.proxy === undefined ? {} : { proxy: deps.proxy });
    const openWebSocket = deps.openWebSocket ?? nodeWebSocket;
    // Every request of every page and frame passes the fence first; the app's own origin is answered by the page's
    // routes below (registered later on the page, so they come first) and never reaches the network.
    const refused = new WeakSet<Request>();
    await context.route(
      () => true,
      async (route) => {
        const request = route.request();
        const decision = await fenceRequest(request.url(), deps.fence);
        if (!decision.allow) {
          refused.add(request);
          report.blocked.push({ address: addressOf(request.url()), reason: decision.reason });
          return route.abort("blockedbyclient");
        }
        // Fetched from Node with redirects off, each redirect checked by the fence (Chromium would follow it unasked).
        try {
          const headers = request.headers();
          const body = request.postDataBuffer() ?? undefined;
          const result = await fetchThroughFence(request.url(), request.method(), (url, method) => fetchOutside(url, { method, headers, body: method === "GET" || method === "HEAD" ? undefined : body, timeoutMs, signal: outboundStop.signal }), deps.fence);
          if ("answer" in result) {
            const answer = result.answer;
            if (answer.body === undefined) {
              refused.add(request);
              report.failed.push({ address: addressOf(request.url()), reason: TOO_LARGE });
              return await route.abort("failed");
            }
            return await route.fulfill({ status: answer.status, headers: pageHeaders(answer.headers), body: answer.body });
          }
          refused.add(request);
          report.blocked.push({ address: addressOf(result.refused), reason: result.reason });
          return await route.abort("blockedbyclient");
        } catch (error) {
          if (stopped) return undefined;
          refused.add(request);
          report.failed.push({ address: addressOf(request.url()), reason: `failed (${cut(error instanceof Error ? (error.message.split("\n")[0] ?? "") : "no answer", 120)})` });
          return route.abort("failed").catch(() => undefined);
        }
      },
    );
    // WebSockets: an allowed one is bridged through Node's own WebSocket (never `connectToServer()`, which would let
    // Chromium connect by itself).
    await context.routeWebSocket(/.*/, async (socket) => {
      const decision = await fenceRequest(socket.url(), deps.fence);
      if (!decision.allow) {
        report.blocked.push({ address: addressOf(socket.url()), reason: decision.reason });
        await socket.close({ code: 1008, reason: "refused by the check" }).catch(() => undefined);
        return;
      }
      if (stopped) {
        await socket.close({ code: 1001, reason: "the check ended" }).catch(() => undefined);
        return;
      }
      let upstream: OutboundSocket;
      try {
        upstream = openWebSocket(socket.url());
      } catch {
        report.failed.push({ address: addressOf(socket.url()), reason: "failed (the WebSocket could not be opened)" });
        await socket.close({ code: 1011, reason: "failed" }).catch(() => undefined);
        return;
      }
      upstream.binaryType = "arraybuffer";
      const waiting: (string | Buffer)[] = [];
      let waitingBytes = 0;
      let relayed = 0;
      let opened = false;
      let ended = false;
      let upstreamClosed = false;
      const closeUpstream = (): void => {
        upstreams.delete(closeUpstream);
        if (upstreamClosed) return;
        upstreamClosed = true;
        try {
          upstream.close(1000);
        } catch {
          // Already closed.
        }
      };
      upstreams.add(closeUpstream);
      // Over a limit (try 3): both ends close, the page's with 1009 ("message too big"), and it is listed as failed.
      const tooBig = (): void => {
        if (ended) return;
        ended = true;
        waiting.length = 0;
        report.failed.push({ address: addressOf(socket.url()), reason: "too large for the check (a WebSocket over its limit)" });
        closeUpstream();
        void socket.close({ code: 1009, reason: "too large for the check" }).catch(() => undefined);
      };
      const counted = (data: unknown): boolean => {
        const size = byteSize(data);
        relayed += size;
        if (size > socketLimits.message || relayed > socketLimits.total) {
          tooBig();
          return false;
        }
        return true;
      };
      upstream.onopen = () => {
        opened = true;
        if (ended) return;
        waitingBytes = 0;
        for (const message of waiting.splice(0)) upstream.send(message);
      };
      upstream.onmessage = (event) => {
        const data = event.data;
        if (ended || !counted(data)) return;
        socket.send(typeof data === "string" ? data : Buffer.from(data as ArrayBuffer));
      };
      upstream.onerror = () => {
        if (!opened && !ended) report.failed.push({ address: addressOf(socket.url()), reason: "failed (the WebSocket did not connect)" });
      };
      upstream.onclose = (event) => {
        upstreams.delete(closeUpstream);
        upstreamClosed = true;
        if (ended) return;
        ended = true;
        const code = event.code === 1000 || (event.code >= 3000 && event.code <= 4999) ? event.code : 1011;
        void socket.close({ code, reason: cut(event.reason, 100) }).catch(() => undefined);
      };
      socket.onMessage((message) => {
        if (ended || !counted(message)) return;
        if (opened) return upstream.send(message);
        waitingBytes += byteSize(message);
        if (waitingBytes > socketLimits.waiting) return tooBig();
        waiting.push(message);
      });
      socket.onClose(() => {
        ended = true;
        closeUpstream();
      });
    });
    const page = await context.newPage();
    context.on("page", (other) => {
      if (other === page) return;
      report.notes.push("The page opened a new tab or window; it was closed (only the app's page is checked).");
      void other.close().catch(() => undefined);
    });
    await watch(context, page, report, refused);
    await routeWorkshop(page, files, viewOnly ? undefined : CHECK_TOKEN, CHECK_WORKSHOP);
    // Server code (AGENTS.md rule 17) is never run in the check: it would need the app's secrets and more rights.
    await page.route(`${CHECK_WORKSHOP.origin}/api/apps/${CHECK_WORKSHOP.nickname}/server**`, (route) => {
      if (!report.notes.includes(`${SERVER_NOT_RUN} Calls to workshopData.server answered 503 here; the page around them is checked.`)) {
        report.notes.push(`${SERVER_NOT_RUN} Calls to workshopData.server answered 503 here; the page around them is checked.`);
      }
      return route.fulfill({ status: 503, headers: { "access-control-allow-origin": "*", "content-type": "application/json" }, body: JSON.stringify({ message: SERVER_NOT_RUN }) });
    });
    const address = `${CHECK_WORKSHOP.origin}/apps/${CHECK_WORKSHOP.nickname}/${viewOnly ? "" : `#edit=${CHECK_TOKEN}`}`;
    try {
      await page.goto(address, { waitUntil: "load", timeout: timeoutMs });
    } catch (error) {
      report.notes.push(`The page did not finish loading: ${cut(error instanceof Error ? (error.message.split("\n")[0] ?? "") : "", 160)}`);
    }
    await page.waitForLoadState("networkidle", { timeout: NETWORK_IDLE_MS }).catch(() => undefined);
    await page.waitForTimeout(SETTLE_MS);
    for (const action of actions) {
      if (stopped) break;
      report.actions.push({ action: describeAction(action), outcome: await runAction(page, action) });
    }
    report.screenshots.push({ width: PHONE_VIEWPORT.width, jpeg: await page.screenshot({ type: "jpeg", quality: 70 }) });
    await page.setViewportSize({ ...DESKTOP_VIEWPORT });
    await page.waitForTimeout(SETTLE_MS);
    report.screenshots.push({ width: DESKTOP_VIEWPORT.width, jpeg: await page.screenshot({ type: "jpeg", quality: 70 }) });
    return report;
  };
  const running = run();
  // Closed in every case: at once when it is open, and when its launch finishes when the time ran out before. Outside
  // fetches still running are aborted and every outside WebSocket is closed (try 3), so nothing outlives the check.
  const closeBrowser = async (): Promise<void> => {
    outboundStop.abort();
    for (const closeUpstream of [...upstreams]) closeUpstream();
    await browser?.close().catch(() => undefined);
  };
  const closed = running.then(closeBrowser, closeBrowser);
  const result = (async () => {
    try {
      return await Promise.race([running, timeUp]);
    } finally {
      clearTimeout(timer);
      stopped = true;
      await closeBrowser();
    }
  })();
  return { result, closed };
}

const list = <T>(title: string, items: readonly T[], line: (item: T) => string): string[] => {
  if (items.length === 0) return [`${title}: none.`];
  const shown = items.slice(0, MAX_LISTED).map((item) => `- ${line(item)}`);
  const more = items.length > MAX_LISTED ? [`- ... and ${items.length - MAX_LISTED} more`] : [];
  return [`${title} (${items.length}):`, ...shown, ...more];
};

/** The answer's text (the screenshots follow it as pictures). */
export function reportText(report: PageCheckReport): string {
  const at = (item: { message: string; where?: string }): string => (item.where === undefined ? item.message : `${item.message} (${item.where})`);
  return [
    `Page check of the app at ${PHONE_VIEWPORT.width} px, ${report.viewOnly ? "as a visitor (without the edit link)" : "with the edit link (as the app's builder)"}; the screenshots at ${PHONE_VIEWPORT.width} and ${DESKTOP_VIEWPORT.width} px were taken after the actions. The workshop's data, photos and AI are stand-ins here.`,
    ...(report.actions.length === 0 ? ["Actions: none asked."] : ["Actions:", ...report.actions.map((a, i) => `${i + 1}. ${a.action}: ${a.outcome}`)]),
    ...list("Uncaught errors", report.errors, at),
    ...list("Console errors", report.consoleErrors, at),
    ...list("Failed requests", report.failed, (r) => `${r.address}: ${r.reason}`),
    ...list("Blocked requests", report.blocked, (r) => `${r.address}: ${r.reason}`),
    ...report.notes,
    errorCount(report) === 0 ? "No error found. Look at the screenshots for what errors cannot show (an empty area, overlapping or unreadable text, a wrong place)." : "Fix what is listed, then check again.",
  ].join("\n");
}

/**
 * Ticket 3.38: only the lists that hold something (uncaught errors, console errors, failed and blocked requests), as
 * reportText writes them: the error list the fix prompt quotes. Empty when the check found no error.
 */
export function errorListText(report: PageCheckReport): string {
  const at = (item: { message: string; where?: string }): string => (item.where === undefined ? item.message : `${item.message} (${item.where})`);
  const request = (r: { address: string; reason: string }): string => `${r.address}: ${r.reason}`;
  return [
    ...(report.errors.length === 0 ? [] : list("Uncaught errors", report.errors, at)),
    ...(report.consoleErrors.length === 0 ? [] : list("Console errors", report.consoleErrors, at)),
    ...(report.failed.length === 0 ? [] : list("Failed requests", report.failed, request)),
    ...(report.blocked.length === 0 ? [] : list("Blocked requests", report.blocked, request)),
  ].join("\n");
}

/** Ticket 3.38: what the runner's own check found: the error count and the error list (page-derived text, for the fix prompt only). */
export interface FinalPageCheck {
  errors: number;
  list: string;
}

/**
 * Ticket 3.38: the runner's final check of the finished app: the same check as check_page, with no actions and the edit
 * link, screenshots at both widths (not read). It is not one of the agent's MAX_PAGE_CHECKS (it never goes through
 * PageChecks): the runner makes at most FINAL_PAGE_CHECKS of these per build. Undefined when it could not run (the
 * browser did not start, or the PAGE_CHECK_TIMEOUT_MS ran out). Returns only once the browser is closed (at most
 * CLOSE_WAIT_MS after the answer), so it never leaves a Chromium running beside the next one. Never throws, never logs.
 */
export async function finalPageCheck(workspace: string, deps: PageCheckDeps = {}): Promise<FinalPageCheck | undefined> {
  let started: StartedPageCheck | undefined;
  try {
    started = startPageCheck(workspace, [], false, deps);
    const report = await started.result;
    return report === undefined ? undefined : { errors: errorCount(report), list: errorListText(report) };
  } catch {
    return undefined;
  } finally {
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<void>((resolve) => {
      waitTimer = setTimeout(resolve, deps.closeWaitMs ?? CLOSE_WAIT_MS);
    });
    await Promise.race([started?.closed ?? Promise.resolve(), waited]);
    clearTimeout(waitTimer);
  }
}

type ToolAnswer = { content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[]; isError?: boolean };

const textAnswer = (text: string, isError = false): ToolAnswer => ({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });

/**
 * One build's page checks: counts them (MAX_PAGE_CHECKS), runs each (PAGE_CHECK_TIMEOUT_MS) and tells the runner only
 * counts (`onCheck`). Never throws: every outcome is an answer the agent reads, and the build goes on.
 */
export class PageChecks {
  private used = 0;
  /** The check in progress: calls run one at a time, so never more than one Chromium at once (try 2, finding F5). */
  private running: Promise<void> = Promise.resolve();

  constructor(
    private readonly workspace: string,
    private readonly onCheck: (entry: PageCheckLog) => void = () => undefined,
    private readonly deps: PageCheckDeps = {},
    private readonly maxChecks: number = MAX_PAGE_CHECKS,
  ) {}

  /**
   * Ticket 3.38 try 2: resolves once no check of this run is in progress (its browser closed, or CLOSE_WAIT_MS after its
   * answer). ClaudeAgent waits for it before its run ends, so a run stopped mid-check leaves no Chromium behind.
   */
  idle(): Promise<void> {
    return this.running;
  }

  async call(input: unknown): Promise<ToolAnswer> {
    const parsed = parsePageCheckInput(input);
    if (!parsed.ok) return textAnswer(parsed.reason, true);
    if (this.used >= this.maxChecks) {
      this.onCheck({ outcome: "refused" });
      return textAnswer(PAGE_CHECKS_SPENT, true);
    }
    this.used += 1;
    const before = this.running;
    let done: () => void = () => undefined;
    this.running = new Promise<void>((resolve) => {
      done = resolve;
    });
    let report: PageCheckReport | undefined;
    let started: StartedPageCheck | undefined;
    try {
      await before;
      started = startPageCheck(this.workspace, parsed.input.actions, parsed.input.viewOnly, this.deps);
      report = await started.result;
    } catch {
      this.onCheck({ outcome: "error" });
      return textAnswer(PAGE_CHECK_FAILED, true);
    } finally {
      // The next check starts only once this one's browser is closed (a launch that finished after the time ran out
      // included, try 3), but never waits longer than CLOSE_WAIT_MS for it.
      const closeWait = this.deps.closeWaitMs ?? CLOSE_WAIT_MS;
      let waitTimer: ReturnType<typeof setTimeout> | undefined;
      const waited = new Promise<void>((resolve) => {
        waitTimer = setTimeout(resolve, closeWait);
      });
      void Promise.race([started?.closed ?? Promise.resolve(), waited]).then(() => {
        clearTimeout(waitTimer);
        done();
      });
    }
    if (report === undefined) {
      this.onCheck({ outcome: "timeout" });
      return textAnswer(PAGE_CHECK_TOO_LONG, true);
    }
    this.onCheck({ outcome: "done", errors: errorCount(report) });
    return {
      content: [
        { type: "text", text: reportText(report) },
        ...report.screenshots.flatMap((shot) => [
          { type: "text" as const, text: `Screenshot at ${shot.width} px:` },
          { type: "image" as const, data: shot.jpeg.toString("base64"), mimeType: "image/jpeg" },
        ]),
      ],
    };
  }
}

/** What the agent reads about the tool. */
export const PAGE_CHECK_DESCRIPTION = [
  "Opens the app in this folder in a headless browser, as the workshop publishes it (its security policy and sandbox, the workshop's data, photos, AI and edit link as stand-ins; server code is not run), does the actions you list in order at 375 px wide, and answers with uncaught errors (message and file:line), console errors, failed and blocked requests (address and reason) and screenshots at 375 and 1280 px taken after the actions.",
  "Each action finds its element by a CSS selector or by its visible text (the first match): click, type (replaces the field's value), hover, press (a key such as Enter, on the element or the page), scroll (to the element, or one screen down) or wait (ms, at most 5000). An element that is not found is reported, not an error.",
  `The page may load only https addresses on the public internet. At most ${MAX_PAGE_CHECKS} checks per build, ${PAGE_CHECK_TIMEOUT_MS / 1000} s each.`,
].join(" ");

const actionSchema = z
  .object({
    do: z.enum(PAGE_ACTION_KINDS),
    selector: z.string().optional().describe("A CSS selector of the element"),
    text: z.string().optional().describe("The element's visible text (instead of a selector)"),
    value: z.string().optional().describe("type: what to type"),
    key: z.string().optional().describe("press: the key, such as Enter"),
    ms: z.number().int().optional().describe(`wait: milliseconds, at most ${MAX_WAIT_MS}`),
  })
  .strict();

/** The in-process MCP server holding `check_page` (Claude Code names the tool `mcp__page__check_page`). */
export function pageCheckServer(checks: PageChecks): McpSdkServerConfigWithInstance {
  return createSdkMcpServer({
    name: PAGE_CHECK_SERVER,
    version: "1.0.0",
    alwaysLoad: true,
    // Above the time a call may wait for the checks before it (one at a time) plus its own, so the check answers first.
    timeout: (MAX_PAGE_CHECKS + 1) * (PAGE_CHECK_TIMEOUT_MS + CLOSE_WAIT_MS),
    tools: [
      tool(
        PAGE_CHECK_TOOL_NAME,
        PAGE_CHECK_DESCRIPTION,
        {
          actions: z.array(actionSchema).max(MAX_PAGE_ACTIONS).optional().describe("What to do on the page before the screenshots, in order"),
          view_only: z.boolean().optional().describe("true: open the app as a visitor, without its edit link"),
        },
        (args) => checks.call(args),
        { annotations: { openWorldHint: true } },
      ),
    ],
  });
}

