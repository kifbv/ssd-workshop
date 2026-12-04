/**
 * Ticket 3.32: an app's `server/` folder as the deploy check sees it, and as the deployer packs it into its Lambda zip
 * (the folder plus the workshop's entry file, ./wrappers.ts). Pure, and no dependency: the zip is written here (stored
 * or deflated entries, CRC-32 from node:zlib).
 */
import { crc32, deflateRawSync } from "node:zlib";
import {
  LAMBDA_RUNTIMES,
  MAX_SERVER_BYTES,
  parseSchedules,
  SCHEDULES_FILE,
  SERVER_ENTRIES,
  SERVER_FOLDER,
  type Schedule,
  type ServerRuntime,
} from "./limits.js";
import { NODE_WRAPPER, PYTHON_WRAPPER, WRAPPER_FILES, WRAPPER_HANDLERS } from "./wrappers.js";

/** A file as the check and the deployer see it (../build/check.ts AppFile). */
export interface ServerInputFile {
  path: string;
  kind: string;
  bytes: Uint8Array;
}

export const isServerPath = (path: string): boolean => path === SERVER_FOLDER || path.startsWith(`${SERVER_FOLDER}/`);

/** The app's server code, ready to deploy. */
export interface ServerCode {
  runtime: ServerRuntime;
  /** The Lambda runtime identifier (`nodejs22.x`, `python3.13`). */
  lambdaRuntime: string;
  handler: string;
  schedules: Schedule[];
  /** The files under `server/` (plain files only). */
  files: ServerInputFile[];
  bytes: number;
}

export type ServerRead = { kind: "none" } | { kind: "ok"; code: ServerCode } | { kind: "problems"; problems: { file?: string; reason: string }[] };

export const BOTH_ENTRIES_REASON = "The server folder has both server/index.mjs (Node.js) and server/main.py (Python): keep one.";
export const NO_ENTRY_REASON =
  "The server folder needs its entry file: server/index.mjs (Node.js, export async function handle(request)) or server/main.py (Python, def handle(request)).";
export const serverTooBigReason = (bytes: number): string =>
  `The server folder is ${(bytes / (1024 * 1024)).toFixed(1)} MB; the limit is ${MAX_SERVER_BYTES / (1024 * 1024)} MB.`;

/** Reads the app's `server/` folder: none, the code to deploy, or the problems that keep it from deploying. */
export function readServerCode(files: readonly ServerInputFile[]): ServerRead {
  const inFolder = files.filter((file) => isServerPath(file.path));
  if (inFolder.length === 0) return { kind: "none" };
  const plain = inFolder.filter((file) => file.kind === "file");
  const problems: { file?: string; reason: string }[] = [];
  const has = (path: string): boolean => plain.some((file) => file.path === path);
  const node = has(SERVER_ENTRIES.node);
  const python = has(SERVER_ENTRIES.python);
  if (node && python) problems.push({ file: SERVER_FOLDER, reason: BOTH_ENTRIES_REASON });
  if (!node && !python) problems.push({ file: SERVER_FOLDER, reason: NO_ENTRY_REASON });
  const bytes = plain.reduce((sum, file) => sum + file.bytes.length, 0);
  if (bytes > MAX_SERVER_BYTES) problems.push({ file: SERVER_FOLDER, reason: serverTooBigReason(bytes) });
  let schedules: Schedule[] = [];
  const schedulesFile = plain.find((file) => file.path === SCHEDULES_FILE);
  if (schedulesFile !== undefined) {
    const parsed = parseSchedules(new TextDecoder("utf-8", { fatal: false }).decode(schedulesFile.bytes));
    if (parsed.ok) schedules = parsed.schedules;
    else problems.push({ file: SCHEDULES_FILE, reason: parsed.reason });
  }
  if (problems.length > 0) return { kind: "problems", problems };
  const runtime: ServerRuntime = node ? "node" : "python";
  return { kind: "ok", code: { runtime, lambdaRuntime: LAMBDA_RUNTIMES[runtime], handler: WRAPPER_HANDLERS[runtime], schedules, files: plain, bytes } };
}

/** The Lambda zip: the workshop's entry file at the top, then `server/...` as in the repository. */
export function serverZip(code: ServerCode): Uint8Array {
  const wrapper = { path: WRAPPER_FILES[code.runtime], bytes: new TextEncoder().encode(code.runtime === "node" ? NODE_WRAPPER : PYTHON_WRAPPER) };
  return zip([wrapper, ...code.files.map((file) => ({ path: file.path, bytes: file.bytes }))]);
}

/** A plain zip (PKZIP 2.0): each entry deflated when that is smaller, else stored. Fixed time stamp (1 Jan 1980). */
export function zip(entries: readonly { path: string; bytes: Uint8Array }[]): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path, "utf8");
    const raw = Buffer.from(entry.bytes);
    const deflated = deflateRawSync(raw);
    const useDeflate = deflated.length < raw.length;
    const data = useDeflate ? deflated : raw;
    const crc = crc32(raw) >>> 0;
    const method = useDeflate ? 8 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12); // 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4); // made by Unix, 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38); // a plain file, rw-r--r--
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralBytes = centrals.reduce((sum, b) => sum + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, ...centrals, end]));
}
