import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BOTH_ENTRIES_REASON, NO_ENTRY_REASON, readServerCode, serverZip, type ServerInputFile } from "./package.js";
import { MAX_SERVER_BYTES } from "./limits.js";

const enc = (text: string) => new TextEncoder().encode(text);
const file = (path: string, text: string): ServerInputFile => ({ path, kind: "file", bytes: enc(text) });
// Built at run time from parts (GitHub push protection).
const STAND_IN = ["stand", "in", "weather", "3b7e", "1d0c"].join("-");

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function unzipped(bytes: Uint8Array): string {
  const dir = mkdtempSync(join(tmpdir(), "app-server-"));
  dirs.push(dir);
  writeFileSync(join(dir, "code.zip"), bytes);
  execFileSync("python3", ["-I", "-c", "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])", join(dir, "code.zip"), join(dir, "code")]);
  return join(dir, "code");
}

describe("readServerCode", () => {
  it("WHEN there is no server folder THEN there is no server code", () => {
    expect(readServerCode([file("index.html", "<p>x</p>")])).toEqual({ kind: "none" });
  });

  it("reads a Node.js or Python entry and the schedules", () => {
    const node = readServerCode([file("index.html", ""), file("server/index.mjs", "export function handle(){}"), file("server/schedules.json", '[{"name":"refresh","every":30}]')]);
    expect(node).toMatchObject({ kind: "ok", code: { runtime: "node", lambdaRuntime: "nodejs22.x", handler: "workshop-server.handler", schedules: [{ name: "refresh", every: 30 }] } });
    const python = readServerCode([file("server/main.py", "def handle(r): return {}"), { path: "server", kind: "dir", bytes: new Uint8Array() }]);
    expect(python).toMatchObject({ kind: "ok", code: { runtime: "python", lambdaRuntime: "python3.13", handler: "workshop_server.handler", schedules: [] } });
  });

  it("refuses no entry, two entries, a folder over 10 MB, and bad schedules", () => {
    expect(readServerCode([file("server/util.mjs", "")])).toEqual({ kind: "problems", problems: [{ file: "server", reason: NO_ENTRY_REASON }] });
    expect(readServerCode([file("server/index.mjs", ""), file("server/main.py", "")])).toEqual({ kind: "problems", problems: [{ file: "server", reason: BOTH_ENTRIES_REASON }] });
    const big = { path: "server/big.json", kind: "file", bytes: new Uint8Array(MAX_SERVER_BYTES + 1) };
    expect(readServerCode([file("server/index.mjs", ""), big])).toMatchObject({ kind: "problems", problems: [{ file: "server", reason: expect.stringContaining("10 MB") as unknown }] });
    const four = JSON.stringify(["a", "b", "c", "d"].map((name) => ({ name, every: 15 })));
    expect(readServerCode([file("server/index.mjs", ""), file("server/schedules.json", four)])).toMatchObject({ kind: "problems", problems: [{ file: "server/schedules.json" }] });
    expect(readServerCode([file("server/index.mjs", ""), file("server/schedules.json", '[{"name":"x","every":5}]')])).toMatchObject({ kind: "problems" });
  });
});

describe("the Lambda zip and the workshop's entry (secrets in the environment, never in the answer or the logs)", () => {
  it("WHEN the Node.js entry runs THEN the app reads its secret from process.env, the answer and logs hide the value", () => {
    const read = readServerCode([
      file(
        "server/index.mjs",
        `export async function handle(request) {
  console.log("using key " + process.env.WEATHER_KEY);
  if (request.path === "/leak") return { body: { key: process.env.WEATHER_KEY } };
  return { status: 201, body: { ok: true, len: process.env.WEATHER_KEY.length, path: request.path, editor: request.editor, schedule: request.schedule } };
}`,
      ),
    ]);
    if (read.kind !== "ok") throw new Error("not ok");
    const dir = unzipped(serverZip(read.code));
    // A stand-in for the runtime's AWS SDK: answers GetParameters from the folder it is asked about.
    mkdirSync(join(dir, "node_modules/@aws-sdk/client-ssm"), { recursive: true });
    writeFileSync(join(dir, "node_modules/@aws-sdk/client-ssm/package.json"), JSON.stringify({ name: "@aws-sdk/client-ssm", type: "module", main: "index.js" }));
    writeFileSync(
      join(dir, "node_modules/@aws-sdk/client-ssm/index.js"),
      `export class GetParametersCommand { constructor(input) { this.input = input; } }
export class SSMClient { async send(c) { if (!c.input.WithDecryption) throw new Error("plain"); return { Parameters: c.input.Names.filter((n) => n.endsWith("/WEATHER_KEY")).map((n) => ({ Name: n, Value: process.env.STAND_IN })) }; } }`,
    );
    const script = `const m = await import(${JSON.stringify(join(dir, "workshop-server.mjs"))});
const a = await m.handler({ method: "GET", path: "/forecast", editor: true });
const b = await m.handler({ method: "GET", path: "/leak" });
const c = await m.handler({ method: "SCHEDULE", path: "/", schedule: "refresh" });
process.stdout.write(JSON.stringify({ a, b, c }) + "\\n");`;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: dir,
      env: { PATH: process.env["PATH"], STAND_IN, WORKSHOP_SECRET_NAMES: "WEATHER_KEY,MISSING_KEY", WORKSHOP_SECRETS_FOLDER: "/ssd-workshop/apps/ada" },
      encoding: "utf8",
    });
    expect(out).not.toContain(STAND_IN);
    expect(out).toContain("using key [secret WEATHER_KEY]");
    const last = JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as Record<string, { status: number; type: string; body: string }>;
    expect(last["a"]).toEqual({ status: 201, type: "application/json", body: JSON.stringify({ ok: true, len: STAND_IN.length, path: "/forecast", editor: true, schedule: null }) });
    expect(last["b"]?.body).toBe(JSON.stringify({ key: "[secret WEATHER_KEY]" }));
    expect(JSON.parse(last["c"]?.body ?? "{}")).toMatchObject({ schedule: "refresh" });
  });

  it("WHEN the Python entry runs THEN the app reads its secret from os.environ, the answer and logs hide the value", () => {
    const read = readServerCode([
      file(
        "server/main.py",
        `import os
def handle(request):
    print("using key " + os.environ["WEATHER_KEY"])
    if request["path"] == "/leak":
        return {"body": {"key": os.environ["WEATHER_KEY"]}}
    return {"ok": True, "len": len(os.environ["WEATHER_KEY"]), "missing": "MISSING_KEY" in os.environ, "schedule": request["schedule"]}
`,
      ),
    ]);
    if (read.kind !== "ok") throw new Error("not ok");
    const dir = unzipped(serverZip(read.code));
    writeFileSync(
      join(dir, "boto3.py"),
      `import os
class _C:
    def get_parameters(self, Names, WithDecryption):
        assert WithDecryption
        return {"Parameters": [{"Name": n, "Value": os.environ["STAND_IN"]} for n in Names if n.endswith("/WEATHER_KEY")]}
def client(name):
    return _C()
`,
    );
    const out = execFileSync(
      "python3",
      ["-c", `import json, workshop_server as w\na = w.handler({"path": "/x"}, None)\nb = w.handler({"path": "/leak"}, None)\nprint(json.dumps({"a": a, "b": b}))`],
      { cwd: dir, env: { PATH: process.env["PATH"], STAND_IN, WORKSHOP_SECRET_NAMES: "WEATHER_KEY,MISSING_KEY", WORKSHOP_SECRETS_FOLDER: "/ssd-workshop/apps/ada" }, encoding: "utf8" },
    );
    expect(out).not.toContain(STAND_IN);
    expect(out).toContain("using key [secret WEATHER_KEY]");
    const last = JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as Record<string, { status: number; type: string; body: string }>;
    expect(last["a"]?.status).toBe(200);
    expect(JSON.parse(last["a"]?.body ?? "{}")).toEqual({ ok: true, len: STAND_IN.length, missing: false, schedule: null });
    expect(JSON.parse(last["b"]?.body ?? "{}")).toEqual({ key: "[secret WEATHER_KEY]" });
  });
});
