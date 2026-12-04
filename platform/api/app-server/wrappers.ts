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
 *
 * Ticket 3.32 try 2:
 * - Logs (finding C): Node.js masks what `console.*` prints AFTER formatting every argument (objects, errors and their
 *   stacks included, `util.format`); Python masks every log record through a `logging.Filter` on the root logger and its
 *   handlers and through `logging.Formatter.format` (tracebacks included), besides stdout and stderr. An error thrown by
 *   the app's `handle` is caught: the log gets only its name ("The app's server code failed: TypeError") and the page a
 *   500 `{"message": "The app's server code failed."}`, so a message or traceback holding a value never reaches the
 *   Lambda runtime's own error log.
 * - Data and media (finding B): `handle(request, workshop)` gets helpers (also importable: `workshop` from
 *   `../workshop-server.mjs`, or `from workshop_server import workshop`) that call the workshop's data and media APIs for
 *   THIS app only (`WORKSHOP_APP`), with the app's server key (SSM `workshop-server` in its folder, read with the
 *   secrets, hidden like them) as the bearer: `workshop.data.get(key)`, `.set(key, value)`, `.remove(key)`,
 *   `workshop.media.upload(bytes)` (answers the file's address) and `.remove(address)`. The same limits as the page's
 *   edit link apply (sizes, daily write budgets).
 * - Ticket 3.34: `workshop.email.send({ to, subject, text })` (Python: `workshop.email.send(to=..., subject=..., text=...)`)
 *   posts to the app's email route with the server key (../app-email/email.ts): the only way an app sends email.
 */

import { SERVER_KEY_NAME, SITE_DOMAIN } from "../settings.js";

/** Seconds a loaded set of secrets is kept before the next call reads them again. */
export const SECRETS_REFRESH_SECONDS = 300;
/** The handler setting of the function, per runtime. */
export const WRAPPER_HANDLERS = { node: "workshop-server.handler", python: "workshop_server.handler" } as const;
/** The entry file's name in the zip, per runtime. */
export const WRAPPER_FILES = { node: "workshop-server.mjs", python: "workshop_server.py" } as const;
/** Ticket 3.32 try 2: what the page gets when the app's `handle` throws (the log gets the error's name only). */
export const HANDLER_FAILED_MESSAGE = "The app's server code failed.";

export const NODE_WRAPPER = `// The workshop's entry (ticket 3.32): loads the app's secrets, calls server/index.mjs's handle(request, workshop).
import { randomBytes } from "node:crypto";
import { format } from "node:util";
import { SSMClient, GetParametersCommand } from "@aws-sdk/client-ssm";

const REFRESH_MS = ${SECRETS_REFRESH_SECONDS} * 1000;
const MIN_HIDDEN = 8;
const SERVER_KEY = "${SERVER_KEY_NAME}";
const SITE = "https://${SITE_DOMAIN}";
const FAILED = ${JSON.stringify(HANDLER_FAILED_MESSAGE)};
const ssm = new SSMClient({});
let loadedAt = 0;
let hidden = [];
let serverKey = null;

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
  stream.write = (chunk, ...rest) =>
    write(typeof chunk === "string" ? hide(chunk) : ArrayBuffer.isView(chunk) ? hide(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("utf8")) : chunk, ...rest);
}
// Errors thrown outside handle (a timer, a promise nobody awaits): only the error's name, never its message or stack.
const nameOf = (error) => (error && typeof error.name === "string" ? error.name : "Error");
process.on("uncaughtException", (error) => console.error("The app's server code failed later: " + nameOf(error)));
process.on("unhandledRejection", (error) => console.error("The app's server code failed later: " + nameOf(error)));
// Every argument is formatted first (objects, errors and their stacks), then masked as one text.
for (const level of ["log", "info", "warn", "error", "debug", "trace"]) {
  const original = console[level].bind(console);
  console[level] = (...args) => original(hide(format(...args)));
}

async function readParameters(folder, names) {
  const found = [];
  for (let at = 0; at < names.length; at += 10) {
    const part = names.slice(at, at + 10);
    const out = await ssm.send(new GetParametersCommand({ Names: part.map((n) => folder + "/" + n), WithDecryption: true }));
    for (const p of out.Parameters || []) {
      const name = String(p.Name).slice(folder.length + 1);
      if (part.includes(name) && typeof p.Value === "string") found.push([name, p.Value]);
    }
  }
  return found;
}

async function loadSecrets() {
  if (Date.now() - loadedAt < REFRESH_MS) return;
  const folder = process.env.WORKSHOP_SECRETS_FOLDER;
  const names = (process.env.WORKSHOP_SECRET_NAMES || "").split(",").filter((n) => /^[A-Z][A-Z0-9_]{0,63}$/.test(n));
  const found = await readParameters(folder, names);
  const key = await readParameters(folder, [SERVER_KEY]);
  serverKey = key.length === 1 && /^[A-Za-z0-9_-]{43}$/.test(key[0][1]) ? key[0][1] : null;
  for (const name of names) delete process.env[name];
  for (const [name, value] of found) process.env[name] = value;
  hidden = [...found.filter(([, v]) => v.length >= MIN_HIDDEN), ...key].sort((a, b) => b[1].length - a[1].length);
  loadedAt = Date.now();
}

// ---- The app's own data and media, through the workshop's APIs, with the app's server key (this app only). ----
async function call(method, path, body, type) {
  if (serverKey === null) throw new Error("This app's server key is not ready yet. Deploy the app again.");
  const app = String(process.env.WORKSHOP_APP || "");
  const headers = { accept: "application/json" };
  headers.authorization = "Bearer " + serverKey;
  if (body !== undefined) headers["content-type"] = type;
  const response = await fetch(SITE + "/api/apps/" + app + path, { method, headers, body });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text === "" ? null : JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (!response.ok) throw new Error(parsed && typeof parsed.message === "string" ? parsed.message : "The workshop answered " + response.status + ".");
  return parsed;
}
function dataPath(key) {
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(key)) throw new Error("A key may only hold letters, digits, dashes and underscores.");
  return "/data/" + key;
}
function mediaId(address) {
  const folder = SITE + "/app-media/" + String(process.env.WORKSHOP_APP || "") + "/";
  const id = typeof address === "string" && address.startsWith(folder) ? address.slice(folder.length) : "";
  if (!/^[A-Za-z0-9_-]{22}$/.test(id)) throw new Error("That is not one of this app's files.");
  return id;
}
export const workshop = Object.freeze({
  data: Object.freeze({
    get: (key) => call("GET", dataPath(key)),
    set: async (key, value) => {
      await call("PUT", dataPath(key), JSON.stringify(value === undefined ? null : value), "application/json");
    },
    remove: async (key) => {
      await call("DELETE", dataPath(key));
    },
  }),
  media: Object.freeze({
    upload: async (bytes) => {
      const answer = await call("PUT", "/media/" + randomBytes(16).toString("base64url"), bytes, "application/octet-stream");
      if (!answer || typeof answer.address !== "string") throw new Error("The workshop's answer was not understood.");
      return answer.address;
    },
    remove: async (address) => {
      await call("DELETE", "/media/" + mediaId(address));
    },
  }),
  // Ticket 3.34: an email through the workshop's sender (plain text; recipients the workshop does not allow are left out).
  email: Object.freeze({
    send: async (message) => {
      const { to, subject, text } = message || {};
      const answer = await call("POST", "/email", JSON.stringify({ to, subject, text }), "application/json");
      return { message: answer && typeof answer.message === "string" ? answer.message : "Accepted." };
    },
  }),
});

let app;
export async function handler(event) {
  await loadSecrets();
  const request = {
    method: String(event.method || "GET"),
    path: String(event.path || "/"),
    query: event.query || {},
    headers: event.headers || {},
    body: typeof event.body === "string" ? event.body : "",
    editor: event.editor === true,
    schedule: typeof event.schedule === "string" ? event.schedule : null,
  };
  let answer;
  try {
    app ??= await import("./server/index.mjs");
    answer = await app.handle(request, workshop);
  } catch (error) {
    // Only the error's name: its message or stack could hold a value or a visitor's data.
    console.error("The app's server code failed: " + (error && typeof error.name === "string" ? error.name : "Error"));
    return { status: 500, type: "application/json", body: JSON.stringify({ message: FAILED }) };
  }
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

export const PYTHON_WRAPPER = `# The workshop's entry (ticket 3.32): loads the app's secrets, calls server/main.py's handle(request[, workshop]).
import base64
import importlib
import inspect
import io
import json
import logging
import os
import re
import sys
import time
import urllib.error
import urllib.request

import boto3

REFRESH_SECONDS = ${SECRETS_REFRESH_SECONDS}
MIN_HIDDEN = 8
SERVER_KEY = "${SERVER_KEY_NAME}"
SITE = "https://${SITE_DOMAIN}"
FAILED = ${JSON.stringify(HANDLER_FAILED_MESSAGE)}
_ssm = boto3.client("ssm")
_loaded_at = 0.0
_hidden = []
_server_key = None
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


class _HidingFilter(logging.Filter):
    """Masks a record's message (its arguments filled in) and its traceback before any handler formats it."""

    def filter(self, record):
        try:
            message = record.getMessage()
        except Exception:
            message = str(record.msg)
        record.msg = _hide(message)
        record.args = None
        if record.exc_info:
            record.exc_text = _hide("".join(logging.Formatter().formatException(record.exc_info)))
            record.exc_info = None
        elif isinstance(record.exc_text, str):
            record.exc_text = _hide(record.exc_text)
        if isinstance(record.stack_info, str):
            record.stack_info = _hide(record.stack_info)
        return True


_filter = _HidingFilter()
_format = logging.Formatter.format


def _hiding_format(self, record):
    return _hide(_format(self, record))


# Every formatter's text is masked too (handlers the app adds later, tracebacks).
logging.Formatter.format = _hiding_format


def _install_log_filter():
    root = logging.getLogger()
    if _filter not in root.filters:
        root.addFilter(_filter)
    for handler in root.handlers:
        if _filter not in handler.filters:
            handler.addFilter(_filter)


_install_log_filter()


def _read_parameters(folder, names):
    found = []
    for at in range(0, len(names), 10):
        part = names[at:at + 10]
        out = _ssm.get_parameters(Names=[folder + "/" + n for n in part], WithDecryption=True)
        for p in out.get("Parameters", []):
            name = str(p.get("Name", ""))[len(folder) + 1:]
            if name in part and isinstance(p.get("Value"), str):
                found.append((name, p["Value"]))
    return found


def _load_secrets():
    global _loaded_at, _hidden, _server_key
    if time.time() - _loaded_at < REFRESH_SECONDS:
        return
    folder = os.environ.get("WORKSHOP_SECRETS_FOLDER", "")
    names = [n for n in os.environ.get("WORKSHOP_SECRET_NAMES", "").split(",") if re.fullmatch(r"[A-Z][A-Z0-9_]{0,63}", n)]
    found = _read_parameters(folder, names)
    key = _read_parameters(folder, [SERVER_KEY])
    _server_key = key[0][1] if len(key) == 1 and re.fullmatch(r"[A-Za-z0-9_-]{43}", key[0][1]) else None
    for name in names:
        os.environ.pop(name, None)
    for name, value in found:
        os.environ[name] = value
    _hidden = sorted([f for f in found if len(f[1]) >= MIN_HIDDEN] + key, key=lambda f: -len(f[1]))
    _loaded_at = time.time()


# ---- The app's own data and media, through the workshop's APIs, with the app's server key (this app only). ----
def _call(method, path, body=None, kind=None):
    if _server_key is None:
        raise RuntimeError("This app's server key is not ready yet. Deploy the app again.")
    headers = {"accept": "application/json", "authorization": "Bearer " + _server_key}
    if body is not None:
        headers["content-type"] = kind
    request = urllib.request.Request(SITE + "/api/apps/" + os.environ.get("WORKSHOP_APP", "") + path, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=8) as answer:
            text = answer.read().decode("utf-8")
    except urllib.error.HTTPError as error:
        message = "The workshop answered " + str(error.code) + "."
        try:
            parsed = json.loads(error.read().decode("utf-8"))
            if isinstance(parsed, dict) and isinstance(parsed.get("message"), str):
                message = parsed["message"]
        except Exception:
            pass
        raise RuntimeError(message) from None
    try:
        return json.loads(text) if text != "" else None
    except ValueError:
        return None


def _data_path(key):
    if not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", key):
        raise ValueError("A key may only hold letters, digits, dashes and underscores.")
    return "/data/" + key


class _Data:
    def get(self, key):
        return _call("GET", _data_path(key))

    def set(self, key, value):
        _call("PUT", _data_path(key), json.dumps(value).encode("utf-8"), "application/json")

    def remove(self, key):
        _call("DELETE", _data_path(key))


class _Media:
    def upload(self, data):
        media_id = base64.urlsafe_b64encode(os.urandom(16)).decode("ascii").rstrip("=")
        answer = _call("PUT", "/media/" + media_id, bytes(data), "application/octet-stream")
        if not isinstance(answer, dict) or not isinstance(answer.get("address"), str):
            raise RuntimeError("The workshop's answer was not understood.")
        return answer["address"]

    def remove(self, address):
        folder = SITE + "/app-media/" + os.environ.get("WORKSHOP_APP", "") + "/"
        media_id = address[len(folder):] if isinstance(address, str) and address.startswith(folder) else ""
        if not re.fullmatch(r"[A-Za-z0-9_-]{22}", media_id):
            raise ValueError("That is not one of this app's files.")
        _call("DELETE", "/media/" + media_id)


class _Email:
    """Ticket 3.34: an email through the workshop's sender (plain text; recipients the workshop does not allow are left out)."""

    def send(self, to=None, subject=None, text=None):
        if isinstance(to, dict):
            to, subject, text = to.get("to"), to.get("subject"), to.get("text")
        answer = _call("POST", "/email", json.dumps({"to": to, "subject": subject, "text": text}).encode("utf-8"), "application/json")
        message = answer.get("message") if isinstance(answer, dict) else None
        return {"message": message if isinstance(message, str) else "Accepted."}


class _Workshop:
    data = _Data()
    media = _Media()
    email = _Email()


workshop = _Workshop()


def _takes_workshop(fn):
    try:
        params = list(inspect.signature(fn).parameters.values())
    except (TypeError, ValueError):
        return False
    positional = [p for p in params if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD)]
    return len(positional) >= 2 or any(p.kind == p.VAR_POSITIONAL for p in params)


def handler(event, context):
    global _app
    _install_log_filter()
    _load_secrets()
    request = {
        "method": str(event.get("method") or "GET"),
        "path": str(event.get("path") or "/"),
        "query": event.get("query") or {},
        "headers": event.get("headers") or {},
        "body": event.get("body") if isinstance(event.get("body"), str) else "",
        "editor": event.get("editor") is True,
        "schedule": event.get("schedule") if isinstance(event.get("schedule"), str) else None,
    }
    try:
        if _app is None:
            _app = importlib.import_module("server.main")
        answer = _app.handle(request, workshop) if _takes_workshop(_app.handle) else _app.handle(request)
    except Exception as error:
        # Only the error's name: its message or traceback could hold a value or a visitor's data.
        _install_log_filter()
        print("The app's server code failed: " + type(error).__name__, file=sys.stderr)
        return {"status": 500, "type": "application/json", "body": json.dumps({"message": FAILED}, separators=(",", ":"))}
    _install_log_filter()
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
