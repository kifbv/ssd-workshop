/**
 * Ticket 3.32 (criterion 2), the build eval's `server-weather` case: runs the server code an eval build wrote, with the
 * workshop's real entry file (../../api/app-server/wrappers.ts), on this machine, in a child process per call, as the
 * app's Lambda function would. Its secret comes from a stand-in SSM (a random stand-in key, made at run time, never a
 * literal), and its calls to OpenWeather are answered by a stand-in weather service, which answers only a request that
 * carries the key. What the child prints is kept as the function's log, to search for the key afterwards.
 *
 * Node.js code runs with Node.js 22 like the Lambda runtime; Python code with the machine's `python3`. Nothing here is
 * deployed: it exists for the eval only.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readServerCode, type ServerCode } from "../../api/app-server/package.js";
import type { AppServerInvoker, InvokeResult } from "../../api/app-server/router.js";
import { NODE_WRAPPER, PYTHON_WRAPPER, WRAPPER_FILES } from "../../api/app-server/wrappers.js";
import type { AppFile } from "../../api/build/check.js";

/** The secret the eval spec names, and the stand-in weather the stand-in service answers for any town. */
export const WEATHER_SECRET = "WEATHER_KEY";
export const STAND_IN_WEATHER = { town: "Lyon", temperature: 17.3, sky: "scattered clouds" } as const;
/** The weather service the eval spec names: OpenWeather's API host. */
export const WEATHER_HOST = "api.openweathermap.org";

/** A stand-in key shaped like OpenWeather's (32 hex characters), made at run time (GitHub push protection, decision "(2.14)"). */
export const standInKey = (): string => randomBytes(16).toString("hex");

/** One outside call the server code made: host and path, whether it carried the key, and the stand-in's status. */
export interface OutboundCall {
  host: string;
  path: string;
  keySent: boolean;
  status: number;
}

const RESULT_MARK = "@@workshop-eval-result@@";
/** The OpenWeather paths the stand-in answers (current weather, forecast, geocoding, One Call). */
const ANSWER_PREFIXES = ["/geo/", "/data/2.5/forecast", "/data/3.0/onecall", "/data/2.5/weather"];
const CALL_TIMEOUT_MS = 10_000;

/** The stand-in OpenWeather answers, by path, in the service's own shapes (current weather, forecast, geocoding, One Call). */
export function standInWeatherAnswer(path: string, keySent: boolean): { status: number; body: unknown } {
  if (!keySent) return { status: 401, body: { cod: 401, message: "Invalid API key." } };
  const { town, temperature, sky } = STAND_IN_WEATHER;
  const weather = [{ id: 802, main: "Clouds", description: sky, icon: "03d" }];
  const main = { temp: temperature, feels_like: 16.4, temp_min: 15.9, temp_max: 18.2, pressure: 1016, humidity: 62 };
  if (path.startsWith("/geo/")) return { status: 200, body: [{ name: town, lat: 45.76, lon: 4.84, country: "FR" }] };
  if (path.startsWith("/data/2.5/forecast")) {
    const list = Array.from({ length: 8 }, (_, i) => ({ dt: 1796292000 + i * 10800, dt_txt: `2026-12-03 ${String((i * 3) % 24).padStart(2, "0")}:00:00`, main, weather, wind: { speed: 3.2, deg: 210 } }));
    return { status: 200, body: { cod: "200", cnt: list.length, list, city: { name: town, country: "FR", coord: { lat: 45.76, lon: 4.84 } } } };
  }
  if (path.startsWith("/data/3.0/onecall")) {
    const current = { dt: 1796292000, temp: temperature, feels_like: 16.4, humidity: 62, wind_speed: 3.2, weather };
    return { status: 200, body: { lat: 45.76, lon: 4.84, timezone: "Europe/Paris", current, daily: [{ dt: 1796292000, temp: { day: temperature, min: 15.9, max: 18.2 }, weather }] } };
  }
  if (path.startsWith("/data/2.5/weather")) {
    return { status: 200, body: { coord: { lon: 4.84, lat: 45.76 }, weather, main, wind: { speed: 3.2, deg: 210 }, clouds: { all: 40 }, name: town, sys: { country: "FR" }, cod: 200 } };
  }
  return { status: 404, body: { cod: "404", message: "Not found." } };
}

/** The Node.js driver: a stand-in `fetch` (OpenWeather only), then one call of the workshop's entry. */
const NODE_DRIVER = `const key = process.env.STAND_IN;
const table = JSON.parse(process.env.ANSWERS);
const answers = (path, keySent) => {
  if (!keySent) return { status: 401, body: { cod: 401, message: "Invalid API key." } };
  const prefix = ${JSON.stringify(ANSWER_PREFIXES)}.find((p) => path.startsWith(p));
  return prefix === undefined ? { status: 404, body: { cod: "404", message: "Not found." } } : { status: 200, body: table[prefix] };
};
const outbound = [];
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url ?? String(input));
  const headers = new Headers(init.headers ?? (typeof input === "object" && input.headers ? input.headers : undefined));
  let keySent = url.search.includes(key);
  for (const [, value] of headers) if (value.includes(key)) keySent = true;
  if (typeof init.body === "string" && init.body.includes(key)) keySent = true;
  const answer = url.hostname === ${JSON.stringify(WEATHER_HOST)} ? answers(url.pathname, keySent) : { status: 503, body: { message: "The eval answers OpenWeather only." } };
  outbound.push({ host: url.hostname, path: url.pathname, keySent, status: answer.status });
  return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json; charset=utf-8" } });
};
const entry = await import("./${WRAPPER_FILES.node}");
let result;
try {
  result = { ok: true, answer: await entry.handler(JSON.parse(process.env.EVENT)) };
} catch (error) {
  result = { ok: false, error: error instanceof Error ? error.name : "Error" };
}
process.stdout.write("\\n${RESULT_MARK}" + JSON.stringify({ result, outbound }) + "\\n");
`;

/** A stand-in for the Lambda runtime's AWS SDK v3 SSM client: the app's folder holds WEATHER_KEY, decrypted only. */
const NODE_SSM_STUB = `export class GetParametersCommand { constructor(input) { this.input = input; } }
export class SSMClient {
  async send(command) {
    if (command.input.WithDecryption !== true) throw new Error("not decrypted");
    return { Parameters: command.input.Names.filter((n) => n.endsWith("/${WEATHER_SECRET}")).map((n) => ({ Name: n, Value: process.env.STAND_IN })), InvalidParameters: [] };
  }
}
`;

/** The Python driver: a stand-in `urllib.request.urlopen` (OpenWeather only), then one call of the workshop's entry. */
const PYTHON_DRIVER = `import io, json, os, sys, urllib.error, urllib.parse, urllib.request
key = os.environ["STAND_IN"]
outbound = []
def answers(path, key_sent):
    if not key_sent:
        return 401, {"cod": 401, "message": "Invalid API key."}
    prefix = next((p for p in ${JSON.stringify(ANSWER_PREFIXES)} if path.startswith(p)), None)
    if prefix is None:
        return 404, {"cod": "404", "message": "Not found."}
    return 200, json.loads(os.environ["ANSWERS"])[prefix]
class _Answer(io.BytesIO):
    def __init__(self, status, body, url):
        super().__init__(json.dumps(body).encode("utf-8"))
        self.status = status
        self.code = status
        self.url = url
        self.headers = {"content-type": "application/json; charset=utf-8"}
    def getcode(self):
        return self.status
    def __enter__(self):
        return self
    def __exit__(self, *a):
        return False
def urlopen(request, data=None, timeout=None, **kw):
    url = request.full_url if isinstance(request, urllib.request.Request) else str(request)
    parts = urllib.parse.urlsplit(url)
    key_sent = key in parts.query or (isinstance(request, urllib.request.Request) and any(key in str(v) for v in request.header_items()))
    body = data if data is not None else (request.data if isinstance(request, urllib.request.Request) else None)
    if isinstance(body, (bytes, str)) and key in (body.decode("utf-8", "replace") if isinstance(body, bytes) else body):
        key_sent = True
    status, payload = answers(parts.path, key_sent) if parts.hostname == ${JSON.stringify(WEATHER_HOST)} else (503, {"message": "The eval answers OpenWeather only."})
    outbound.append({"host": parts.hostname, "path": parts.path, "keySent": key_sent, "status": status})
    if status >= 400:
        raise urllib.error.HTTPError(url, status, "error", {}, io.BytesIO(json.dumps(payload).encode("utf-8")))
    return _Answer(status, payload, url)
urllib.request.urlopen = urlopen
sys.path.insert(0, os.getcwd())
import workshop_server
try:
    result = {"ok": True, "answer": workshop_server.handler(json.loads(os.environ["EVENT"]), None)}
except Exception as error:
    result = {"ok": False, "error": type(error).__name__}
sys.stdout.write("\\n${RESULT_MARK}" + json.dumps({"result": result, "outbound": outbound}) + "\\n")
sys.stdout.flush()
`;

/** A stand-in for the Lambda runtime's boto3 SSM client. */
const PYTHON_BOTO3_STUB = `import os
class _Ssm:
    def get_parameters(self, Names, WithDecryption=False):
        if WithDecryption is not True:
            raise RuntimeError("not decrypted")
        return {"Parameters": [{"Name": n, "Value": os.environ["STAND_IN"]} for n in Names if n.endswith("/${WEATHER_SECRET}")], "InvalidParameters": []}
def client(name, **kw):
    return _Ssm()
`;

/** The stand-in answers by path prefix, handed to both drivers (computed here, so they answer alike). */
function standInAnswers(): string {
  return JSON.stringify(Object.fromEntries(ANSWER_PREFIXES.map((p) => [p, standInWeatherAnswer(p, true).body])));
}

/**
 * The app's function on this machine. `call` and `start` run the entry once per request (no warm reuse: each call reads
 * the secret again, which is the cold start's path); `logs` holds everything the code printed, `outbound` its calls.
 */
export class LocalAppServer implements AppServerInvoker {
  readonly logs: string[] = [];
  readonly outbound: OutboundCall[] = [];
  readonly calls: { functionName: string; ok: boolean }[] = [];

  private constructor(
    private readonly dir: string,
    private readonly code: ServerCode,
    private readonly key: string,
  ) {}

  /** Writes the published `server/` files, the entry and the stand-ins to a new folder; undefined without server code. */
  static async create(files: readonly AppFile[], key: string): Promise<LocalAppServer | undefined> {
    const read = readServerCode(files);
    if (read.kind !== "ok") return undefined;
    const dir = await mkdtemp(join(tmpdir(), "ssd-eval-server-"));
    for (const file of read.code.files) {
      const path = join(dir, file.path);
      if (!path.startsWith(`${dir}/`)) continue;
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, file.bytes);
    }
    if (read.code.runtime === "node") {
      await writeFile(join(dir, WRAPPER_FILES.node), NODE_WRAPPER);
      await writeFile(join(dir, "driver.mjs"), NODE_DRIVER);
      const sdk = join(dir, "node_modules/@aws-sdk/client-ssm");
      await mkdir(sdk, { recursive: true });
      await writeFile(join(sdk, "package.json"), JSON.stringify({ name: "@aws-sdk/client-ssm", type: "module", main: "index.js" }));
      await writeFile(join(sdk, "index.js"), NODE_SSM_STUB);
    } else {
      await writeFile(join(dir, WRAPPER_FILES.python), PYTHON_WRAPPER);
      await writeFile(join(dir, "driver.py"), PYTHON_DRIVER);
      await writeFile(join(dir, "boto3.py"), PYTHON_BOTO3_STUB);
    }
    return new LocalAppServer(dir, read.code, key);
  }

  get runtime(): ServerCode["runtime"] {
    return this.code.runtime;
  }

  call(functionName: string, payload: string): Promise<InvokeResult> {
    return this.run(functionName, payload);
  }

  start(functionName: string, payload: string): Promise<InvokeResult> {
    return this.run(functionName, payload);
  }

  async remove(): Promise<void> {
    await rm(this.dir, { recursive: true, force: true });
  }

  private async run(functionName: string, payload: string): Promise<InvokeResult> {
    const node = this.code.runtime === "node";
    const env: Record<string, string> = {
      PATH: process.env["PATH"] ?? "",
      HOME: this.dir,
      STAND_IN: this.key,
      EVENT: payload,
      ANSWERS: standInAnswers(),
      WORKSHOP_APP: "eval-app",
      WORKSHOP_SECRETS_FOLDER: "/ssd-workshop/apps/eval-app",
      WORKSHOP_SECRET_NAMES: WEATHER_SECRET,
    };
    const [command, args] = node ? [process.execPath, ["driver.mjs"]] : ["python3", ["driver.py"]];
    const { output, timedOut } = await new Promise<{ output: string; timedOut: boolean }>((resolve) => {
      const child = spawn(command, args, { cwd: this.dir, env, stdio: ["ignore", "pipe", "pipe"] });
      let text = "";
      let timedOut = false;
      child.stdout.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, CALL_TIMEOUT_MS);
      child.on("close", () => {
        clearTimeout(timer);
        resolve({ output: text, timedOut });
      });
      child.on("error", () => {
        clearTimeout(timer);
        resolve({ output: text, timedOut });
      });
    });
    const at = output.lastIndexOf(RESULT_MARK);
    this.logs.push(at < 0 ? output : output.slice(0, at));
    if (timedOut || at < 0) {
      this.calls.push({ functionName, ok: false });
      return { kind: "failed" };
    }
    const parsed = JSON.parse(output.slice(at + RESULT_MARK.length).trim()) as { result: { ok: boolean; answer?: unknown }; outbound: OutboundCall[] };
    this.outbound.push(...parsed.outbound);
    this.calls.push({ functionName, ok: parsed.result.ok });
    return parsed.result.ok ? { kind: "ok", payload: JSON.stringify(parsed.result.answer) } : { kind: "failed" };
  }
}
