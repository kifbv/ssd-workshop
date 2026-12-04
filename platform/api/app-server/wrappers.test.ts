// Ticket 3.32 try 2: the workshop's entry files (./wrappers.ts) run for real, in a child process per call (Node.js 22 and
// the machine's python3), with stand-ins for the runtime's SSM client and for the network. Findings B (the app's own data
// and media through the workshop's APIs, with its server key) and C (logs masked after formatting, errors caught).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { HANDLER_FAILED_MESSAGE, NODE_WRAPPER, PYTHON_WRAPPER, WRAPPER_FILES } from "./wrappers.js";

const MARK = "@@wrapper-test@@";
const folders: string[] = [];
afterAll(async () => {
  for (const folder of folders) await rm(folder, { recursive: true, force: true });
});

/** The stand-ins: SSM answers WEATHER_KEY and the server key; the network records every call and answers 200 JSON. */
const NODE_SSM = `export class GetParametersCommand { constructor(input) { this.input = input; } }
export class SSMClient {
  async send(command) {
    const values = { WEATHER_KEY: process.env.STAND_IN, "workshop-server": process.env.SERVER_KEY };
    return { Parameters: command.input.Names.map((n) => [n, values[n.split("/").pop()]]).filter(([, v]) => v).map(([n, v]) => ({ Name: n, Value: v })) };
  }
}
`;
const NODE_DRIVER = `const rawWrite = process.stdout.write.bind(process.stdout);
const calls = [];
globalThis.fetch = async (url, init = {}) => {
  const body = init.body === undefined ? null : typeof init.body === "string" ? init.body : Buffer.from(init.body).toString("base64");
  calls.push({ url: String(url), method: init.method, headers: init.headers, body });
  const answer = String(url).endsWith("/email") ? { message: "Accepted." } : String(url).includes("/media/") && init.method === "PUT" ? { address: "https://workshop.rankly.games/app-media/eval-app/" + String(url).split("/").pop() } : String(url).endsWith("/data/notes") && init.method === "GET" ? { kept: 1 } : {};
  return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
};
const entry = await import("./${WRAPPER_FILES.node}");
const answer = await entry.handler(JSON.parse(process.env.EVENT));
// The result goes through the stream as it was before the entry masked it (the test reads the keys from it).
rawWrite("\\n${MARK}" + JSON.stringify({ answer, calls }) + "\\n");
`;
const PYTHON_SSM = `import os
class _Ssm:
    def get_parameters(self, Names, WithDecryption=False):
        values = {"WEATHER_KEY": os.environ["STAND_IN"], "workshop-server": os.environ["SERVER_KEY"]}
        return {"Parameters": [{"Name": n, "Value": values[n.split("/")[-1]]} for n in Names if n.split("/")[-1] in values]}
def client(name, **kw):
    return _Ssm()
`;
const PYTHON_DRIVER = `import io, json, os, sys, urllib.request
calls = []
class _Answer(io.BytesIO):
    def __enter__(self):
        return self
    def __exit__(self, *a):
        return False
def urlopen(request, timeout=None):
    body = request.data.decode("utf-8") if isinstance(request.data, bytes) else None
    calls.append({"url": request.full_url, "method": request.get_method(), "headers": dict(request.header_items()), "body": body})
    answer = {"message": "Accepted."} if request.full_url.endswith("/email") else {"kept": 1} if request.full_url.endswith("/data/notes") and request.get_method() == "GET" else {}
    return _Answer(json.dumps(answer).encode("utf-8"))
urllib.request.urlopen = urlopen
sys.path.insert(0, os.getcwd())
raw = sys.stdout
import workshop_server
answer = workshop_server.handler(json.loads(os.environ["EVENT"]), None)
raw.write("\\n${MARK}" + json.dumps({"answer": answer, "calls": calls}) + "\\n")
raw.flush()
`;

interface Run {
  answer: { status: number; type: string; body: string };
  calls: { url: string; method: string; headers: Record<string, string>; body: string | null }[];
  log: string;
}

async function run(runtime: "node" | "python", code: string, keys: { standIn: string; server: string }): Promise<Run> {
  const dir = await mkdtemp(join(tmpdir(), "ssd-wrapper-"));
  folders.push(dir);
  await mkdir(join(dir, "server"), { recursive: true });
  if (runtime === "node") {
    await writeFile(join(dir, "server/index.mjs"), code);
    await writeFile(join(dir, WRAPPER_FILES.node), NODE_WRAPPER);
    await writeFile(join(dir, "driver.mjs"), NODE_DRIVER);
    const sdk = join(dir, "node_modules/@aws-sdk/client-ssm");
    await mkdir(sdk, { recursive: true });
    await writeFile(join(sdk, "package.json"), JSON.stringify({ name: "@aws-sdk/client-ssm", type: "module", main: "index.js" }));
    await writeFile(join(sdk, "index.js"), NODE_SSM);
  } else {
    await writeFile(join(dir, "server/__init__.py"), "");
    await writeFile(join(dir, "server/main.py"), code);
    await writeFile(join(dir, WRAPPER_FILES.python), PYTHON_WRAPPER);
    await writeFile(join(dir, "driver.py"), PYTHON_DRIVER);
    await writeFile(join(dir, "boto3.py"), PYTHON_SSM);
  }
  const env = {
    PATH: process.env["PATH"] ?? "",
    HOME: dir,
    STAND_IN: keys.standIn,
    SERVER_KEY: keys.server,
    EVENT: JSON.stringify({ method: "GET", path: "/", query: {}, headers: {}, body: "", editor: false }),
    WORKSHOP_APP: "eval-app",
    WORKSHOP_SECRETS_FOLDER: "/ssd-workshop/apps/eval-app",
    WORKSHOP_SECRET_NAMES: "WEATHER_KEY",
  };
  const [command, args] = runtime === "node" ? [process.execPath, ["driver.mjs"]] : ["python3", ["driver.py"]];
  const output = await new Promise<string>((resolve) => {
    const child = spawn(command, args, { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    child.stdout.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    child.on("close", () => {
      clearTimeout(timer);
      resolve(text);
    });
  });
  const at = output.lastIndexOf(MARK);
  if (at < 0) throw new Error(`no result: ${output}`);
  // The result is one line; stderr lines may land after it (stdout and stderr are read as they come), and they are log.
  const rest = output.slice(at + MARK.length);
  const end = rest.indexOf("\n");
  const parsed = JSON.parse((end < 0 ? rest : rest.slice(0, end)).trim()) as Omit<Run, "log">;
  return { ...parsed, log: output.slice(0, at) + (end < 0 ? "" : rest.slice(end)) };
}

// Made at run time: a weather key's shape (32 hex) and a server key's (43 base64url).
const keys = () => ({ standIn: randomBytes(16).toString("hex"), server: randomBytes(32).toString("base64url") });

const NODE_LOGS = `export async function handle(request, workshop) {
  const key = process.env.WEATHER_KEY;
  console.log({ settings: { key } });
  console.error(new Error("could not call with " + key));
  console.log("%s and %o", key, [key]);
  console.info("visitor said", { said: "hello " + key });
  return { body: { ok: true } };
}`;
const NODE_LATE = `export async function handle() {
  const key = process.env.WEATHER_KEY;
  process.stdout.write(new TextEncoder().encode("bytes " + key + "\\n"));
  setTimeout(() => { throw new Error("late " + key); }, 0);
  Promise.reject(new Error("not awaited " + key));
  await new Promise((resolve) => setTimeout(resolve, 50));
  return { body: { ok: true } };
}`;
const NODE_THROWS = `export async function handle() {
  throw new TypeError("failed with " + process.env.WEATHER_KEY);
}`;
const NODE_DATA = `export async function handle(request, workshop) {
  await workshop.data.set("notes", { text: "hello" });
  const kept = await workshop.data.get("notes");
  await workshop.data.remove("old");
  const address = await workshop.media.upload(new Uint8Array([1, 2, 3]));
  await workshop.media.remove(address);
  let refused = "";
  try { await workshop.data.set("../other", 1); } catch (error) { refused = error.message; }
  let other = "";
  try { await workshop.media.remove("https://workshop.rankly.games/app-media/bob/AAAAAAAAAAAAAAAAAAAAAA"); } catch (error) { other = error.message; }
  return { body: { kept, address, refused, other } };
}`;

describe("the Node.js entry (ticket 3.32 try 2)", () => {
  it("WHEN the code logs objects, errors and format strings holding a secret THEN the log holds only [secret NAME] (finding C)", async () => {
    const k = keys();
    const result = await run("node", NODE_LOGS, k);
    expect(result.log).not.toContain(k.standIn);
    expect(result.log).not.toContain(k.server);
    expect(result.log).toContain("[secret WEATHER_KEY]");
    expect(result.log).toContain("could not call with [secret WEATHER_KEY]");
    expect(result.answer.status).toBe(200);
  }, 30_000);

  it("WHEN the code writes bytes, throws from a timer or leaves a promise rejected THEN the log holds no value, only the error's name (try 3)", async () => {
    const k = keys();
    const result = await run("node", NODE_LATE, k);
    expect(result.log).not.toContain(k.standIn);
    expect(result.log).toContain("bytes [secret WEATHER_KEY]");
    expect(result.log).toContain("The app's server code failed later: Error");
    expect(result.answer.status).toBe(200);
  });

  it("WHEN the app's handle throws THEN the page gets a plain 500 and the log only the error's name", async () => {
    const k = keys();
    const result = await run("node", NODE_THROWS, k);
    expect(result.answer).toEqual({ status: 500, type: "application/json", body: JSON.stringify({ message: HANDLER_FAILED_MESSAGE }) });
    expect(result.log).toContain("The app's server code failed: TypeError");
    expect(result.log).not.toContain(k.standIn);
    expect(result.log).not.toContain("failed with");
  }, 30_000);

  it("WHEN the code uses workshop.data and workshop.media THEN they call this app's data and media APIs with the server key, which never shows (finding B)", async () => {
    const k = keys();
    const result = await run("node", NODE_DATA, k);
    expect(result.calls.map((c) => `${c.method} ${c.url.replace(/[A-Za-z0-9_-]{22}$/, "<id>")}`)).toEqual([
      "PUT https://workshop.rankly.games/api/apps/eval-app/data/notes",
      "GET https://workshop.rankly.games/api/apps/eval-app/data/notes",
      "DELETE https://workshop.rankly.games/api/apps/eval-app/data/old",
      "PUT https://workshop.rankly.games/api/apps/eval-app/media/<id>",
      "DELETE https://workshop.rankly.games/api/apps/eval-app/media/<id>",
    ]);
    for (const call of result.calls) expect(call.headers["authorization"]).toBe(`Bearer ${k.server}`);
    expect(result.calls[0]?.body).toBe(JSON.stringify({ text: "hello" }));
    expect(result.calls[0]?.headers["content-type"]).toBe("application/json");
    const body = JSON.parse(result.answer.body) as Record<string, unknown>;
    expect(body["kept"]).toEqual({ kept: 1 });
    expect(body["refused"]).toBe("A key may only hold letters, digits, dashes and underscores.");
    expect(body["other"]).toBe("That is not one of this app's files.");
    expect(JSON.stringify(result.answer)).not.toContain(k.server);
    expect(result.log).not.toContain(k.server);
  }, 30_000);

  it("ticket 3.34: WHEN the code calls workshop.email.send THEN it posts to this app's email route with the server key, as JSON", async () => {
    const k = keys();
    const result = await run("node", `export async function handle(request, workshop) { const sent = await workshop.email.send({ to: ["a@company.example"], subject: "Hi", text: "Hello", html: "<b>dropped</b>" }); return { body: sent }; }`, k);
    expect(result.calls.map((c) => `${c.method} ${c.url}`)).toEqual(["POST https://workshop.rankly.games/api/apps/eval-app/email"]);
    expect(result.calls[0]?.headers["authorization"]).toBe(`Bearer ${k.server}`);
    expect(result.calls[0]?.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(result.calls[0]?.body ?? "")).toEqual({ to: ["a@company.example"], subject: "Hi", text: "Hello" });
    expect(JSON.parse(result.answer.body)).toEqual({ message: "Accepted." });
  }, 30_000);

  it("is importable by the app's code as ../workshop-server.mjs", async () => {
    const k = keys();
    const result = await run("node", `import { workshop } from "../workshop-server.mjs";\nexport async function handle() { await workshop.data.set("notes", 1); return { body: "ok" }; }`, k);
    expect(result.calls.map((c) => c.method)).toEqual(["PUT"]);
  }, 30_000);
});

const PYTHON_LOGS = `import logging, os
logging.basicConfig(level=logging.INFO)
log = logging.getLogger("app.weather")
def handle(request):
    key = os.environ["WEATHER_KEY"]
    log.info("calling with %s", key)
    logging.warning({"key": key})
    try:
        raise ValueError("refused " + key)
    except ValueError:
        log.exception("the call failed")
    print("printed", key)
    return {"body": {"ok": True}}
`;
const PYTHON_THROWS = `import os
def handle(request, workshop):
    raise KeyError("failed with " + os.environ["WEATHER_KEY"])
`;
const PYTHON_DATA = `def handle(request, workshop):
    workshop.data.set("notes", {"text": "hello"})
    kept = workshop.data.get("notes")
    workshop.data.remove("old")
    try:
        workshop.data.set("../other", 1)
        refused = ""
    except ValueError as error:
        refused = str(error)
    return {"body": {"kept": kept, "refused": refused}}
`;

describe("the Python entry (ticket 3.32 try 2)", () => {
  it("WHEN the code logs through logging (child loggers, %s arguments, objects, tracebacks) or prints THEN the log holds only [secret NAME] (finding C)", async () => {
    const k = keys();
    const result = await run("python", PYTHON_LOGS, k);
    expect(result.log).not.toContain(k.standIn);
    expect(result.log).toContain("calling with [secret WEATHER_KEY]");
    expect(result.log).toContain("refused [secret WEATHER_KEY]");
    expect(result.log).toContain("Traceback");
    expect(result.log).toContain("printed [secret WEATHER_KEY]");
    expect(result.answer.status).toBe(200);
  }, 30_000);

  it("WHEN the app's handle raises THEN the page gets a plain 500 and the log only the error's name", async () => {
    const k = keys();
    const result = await run("python", PYTHON_THROWS, k);
    expect(result.answer).toEqual({ status: 500, type: "application/json", body: JSON.stringify({ message: HANDLER_FAILED_MESSAGE }) });
    expect(result.log).toContain("The app's server code failed: KeyError");
    expect(result.log).not.toContain(k.standIn);
    expect(result.log).not.toContain("failed with");
  }, 30_000);

  it("ticket 3.34: WHEN the code calls workshop.email.send THEN it posts to this app's email route with the server key, as JSON", async () => {
    const k = keys();
    const result = await run("python", `def handle(request, workshop):\n    sent = workshop.email.send(to="a@company.example", subject="Hi", text="Hello")\n    again = workshop.email.send({"to": ["b@company.example"], "subject": "Re", "text": "Yes"})\n    return {"body": [sent, again]}\n`, k);
    expect(result.calls.map((c) => `${c.method} ${c.url}`)).toEqual(["POST https://workshop.rankly.games/api/apps/eval-app/email", "POST https://workshop.rankly.games/api/apps/eval-app/email"]);
    for (const call of result.calls) expect(call.headers["Authorization"]).toBe(`Bearer ${k.server}`);
    expect(result.calls.map((c) => JSON.parse(c.body ?? ""))).toEqual([
      { to: "a@company.example", subject: "Hi", text: "Hello" },
      { to: ["b@company.example"], subject: "Re", text: "Yes" },
    ]);
    expect(JSON.parse(result.answer.body)).toEqual([{ message: "Accepted." }, { message: "Accepted." }]);
  }, 30_000);

  it("WHEN the code uses workshop.data THEN it calls this app's data API with the server key (finding B)", async () => {
    const k = keys();
    const result = await run("python", PYTHON_DATA, k);
    expect(result.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "PUT https://workshop.rankly.games/api/apps/eval-app/data/notes",
      "GET https://workshop.rankly.games/api/apps/eval-app/data/notes",
      "DELETE https://workshop.rankly.games/api/apps/eval-app/data/old",
    ]);
    // urllib capitalises header names.
    for (const call of result.calls) expect(call.headers["Authorization"]).toBe(`Bearer ${k.server}`);
    expect(JSON.parse(result.answer.body)).toEqual({ kept: { kept: 1 }, refused: "A key may only hold letters, digits, dashes and underscores." });
    expect(result.log).not.toContain(k.server);
  }, 30_000);
});
