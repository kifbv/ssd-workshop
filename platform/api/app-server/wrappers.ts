/**
 * Ticket 3.32: the workshop's own entry file, packed next to an app's `server/` folder in its Lambda zip. It is the
 * function's handler; it loads the app's secrets into the environment, calls the app's `handle(request)` and shapes
 * the answer. The app's code never sees AWS's event or the edit link: the router sends a plain request.
 *
 * Secrets: the deployer sets `WORKSHOP_SECRET_NAMES` (names only, from SPEC.md's "## Secrets" and the stored ones)
 * and `WORKSHOP_SECRETS_FOLDER` (`/ssd-workshop/apps/<nick>`); the entry reads them with `ssm:GetParameters` (10 at a
 * time, decrypted) at the first call and again after SECRETS_REFRESH_SECONDS, so a value saved after the deploy is
 * picked up within minutes. The role may read only its own folder (the access stack's `ssd-workshop-app-server`
 * policy). A name without a stored value is simply absent.
 *
 * As a guard for the page and the logs, every secret value of 8 or more characters is replaced by `[secret NAME]` in
 * the answer's body and in what the code writes to its logs (stdout and stderr). It is a guard, not a promise: code
 * that sends a value elsewhere, or a value split up, is not caught.
 */

/** Seconds a loaded set of secrets is kept before the next call reads them again. */
export const SECRETS_REFRESH_SECONDS = 300;
/** The handler setting of the function, per runtime. */
export const WRAPPER_HANDLERS = { node: "workshop-server.handler", python: "workshop_server.handler" } as const;
/** The entry file's name in the zip, per runtime. */
export const WRAPPER_FILES = { node: "workshop-server.mjs", python: "workshop_server.py" } as const;

export const NODE_WRAPPER = `// The workshop's entry (ticket 3.32): loads the app's secrets, calls server/index.mjs's handle(request).
import { SSMClient, GetParametersCommand } from "@aws-sdk/client-ssm";

const REFRESH_MS = ${SECRETS_REFRESH_SECONDS} * 1000;
const MIN_HIDDEN = 8;
const ssm = new SSMClient({});
let loadedAt = 0;
let hidden = [];

function hide(text) {
  if (typeof text !== "string") return text;
  let out = text;
  for (const [name, value] of hidden) {
    // The value as written, and as JSON writes it inside a string (quotes, backslashes, controls escaped).
    for (const form of [value, JSON.stringify(value).slice(1, -1)]) out = out.split(form).join("[secret " + name + "]");
  }
  return out;
}

for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream);
  stream.write = (chunk, ...rest) => write(typeof chunk === "string" ? hide(chunk) : Buffer.isBuffer(chunk) ? hide(chunk.toString("utf8")) : chunk, ...rest);
}
for (const level of ["log", "info", "warn", "error", "debug"]) {
  const original = console[level].bind(console);
  console[level] = (...args) => original(...args.map((a) => (typeof a === "string" ? hide(a) : a)));
}

async function loadSecrets() {
  if (Date.now() - loadedAt < REFRESH_MS) return;
  const folder = process.env.WORKSHOP_SECRETS_FOLDER;
  const names = (process.env.WORKSHOP_SECRET_NAMES || "").split(",").filter((n) => /^[A-Z][A-Z0-9_]{0,63}$/.test(n));
  const found = [];
  for (let at = 0; at < names.length; at += 10) {
    const part = names.slice(at, at + 10);
    const out = await ssm.send(new GetParametersCommand({ Names: part.map((n) => folder + "/" + n), WithDecryption: true }));
    for (const p of out.Parameters || []) {
      const name = String(p.Name).slice(folder.length + 1);
      if (part.includes(name) && typeof p.Value === "string") found.push([name, p.Value]);
    }
  }
  for (const name of names) delete process.env[name];
  for (const [name, value] of found) process.env[name] = value;
  hidden = found.filter(([, v]) => v.length >= MIN_HIDDEN).sort((a, b) => b[1].length - a[1].length);
  loadedAt = Date.now();
}

let app;
export async function handler(event) {
  await loadSecrets();
  app ??= await import("./server/index.mjs");
  const request = {
    method: String(event.method || "GET"),
    path: String(event.path || "/"),
    query: event.query || {},
    headers: event.headers || {},
    body: typeof event.body === "string" ? event.body : "",
    editor: event.editor === true,
    schedule: typeof event.schedule === "string" ? event.schedule : null,
  };
  const answer = await app.handle(request);
  let status = 200;
  let type = "application/json";
  let body;
  if (answer && typeof answer === "object" && ("status" in answer || "body" in answer)) {
    status = Number.isInteger(answer.status) ? answer.status : 200;
    const headers = answer.headers || {};
    const given = headers["content-type"] ?? headers["Content-Type"];
    if (typeof answer.body === "string") {
      body = answer.body;
      type = typeof given === "string" ? given : "text/plain; charset=utf-8";
    } else {
      body = JSON.stringify(answer.body ?? null);
      type = typeof given === "string" ? given : "application/json";
    }
  } else if (typeof answer === "string") {
    body = answer;
    type = "text/plain; charset=utf-8";
  } else {
    body = JSON.stringify(answer ?? null);
  }
  return { status, type, body: hide(body) };
}
`;

export const PYTHON_WRAPPER = `# The workshop's entry (ticket 3.32): loads the app's secrets, calls server/main.py's handle(request).
import importlib
import io
import json
import os
import re
import sys
import time

import boto3

REFRESH_SECONDS = ${SECRETS_REFRESH_SECONDS}
MIN_HIDDEN = 8
_ssm = boto3.client("ssm")
_loaded_at = 0.0
_hidden = []
_app = None


def _hide(text):
    if not isinstance(text, str):
        return text
    for name, value in _hidden:
        # The value as written, and as JSON writes it inside a string.
        for form in (value, json.dumps(value, ensure_ascii=False)[1:-1], json.dumps(value)[1:-1]):
            text = text.replace(form, "[secret " + name + "]")
    return text


class _Hiding(io.TextIOBase):
    def __init__(self, inner):
        self._inner = inner

    def write(self, s):
        return self._inner.write(_hide(s))

    def flush(self):
        return self._inner.flush()


sys.stdout = _Hiding(sys.stdout)
sys.stderr = _Hiding(sys.stderr)


def _load_secrets():
    global _loaded_at, _hidden
    if time.time() - _loaded_at < REFRESH_SECONDS:
        return
    folder = os.environ.get("WORKSHOP_SECRETS_FOLDER", "")
    names = [n for n in os.environ.get("WORKSHOP_SECRET_NAMES", "").split(",") if re.fullmatch(r"[A-Z][A-Z0-9_]{0,63}", n)]
    found = []
    for at in range(0, len(names), 10):
        part = names[at:at + 10]
        out = _ssm.get_parameters(Names=[folder + "/" + n for n in part], WithDecryption=True)
        for p in out.get("Parameters", []):
            name = str(p.get("Name", ""))[len(folder) + 1:]
            if name in part and isinstance(p.get("Value"), str):
                found.append((name, p["Value"]))
    for name in names:
        os.environ.pop(name, None)
    for name, value in found:
        os.environ[name] = value
    _hidden = sorted([f for f in found if len(f[1]) >= MIN_HIDDEN], key=lambda f: -len(f[1]))
    _loaded_at = time.time()


def handler(event, context):
    global _app
    _load_secrets()
    if _app is None:
        _app = importlib.import_module("server.main")
    request = {
        "method": str(event.get("method") or "GET"),
        "path": str(event.get("path") or "/"),
        "query": event.get("query") or {},
        "headers": event.get("headers") or {},
        "body": event.get("body") if isinstance(event.get("body"), str) else "",
        "editor": event.get("editor") is True,
        "schedule": event.get("schedule") if isinstance(event.get("schedule"), str) else None,
    }
    answer = _app.handle(request)
    status, kind, body = 200, "application/json", None
    if isinstance(answer, dict) and ("status" in answer or "body" in answer):
        status = answer.get("status") if isinstance(answer.get("status"), int) else 200
        headers = answer.get("headers") or {}
        given = headers.get("content-type", headers.get("Content-Type"))
        if isinstance(answer.get("body"), str):
            body = answer["body"]
            kind = given if isinstance(given, str) else "text/plain; charset=utf-8"
        else:
            body = json.dumps(answer.get("body"), ensure_ascii=False)
            kind = given if isinstance(given, str) else "application/json"
    elif isinstance(answer, str):
        body, kind = answer, "text/plain; charset=utf-8"
    else:
        body = json.dumps(answer, ensure_ascii=False)
    return {"status": status, "type": kind, "body": _hide(body)}
`;
