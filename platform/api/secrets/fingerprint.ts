/**
 * Ticket 3.32 (the approved design's second guard, deferred from 3.31): the deploy check refuses a build whose files
 * contain one of the app's stored secret values, compared by hash, and names the secret, never the value.
 *
 * When a value is saved, the secrets function stores beside its date (`APPSECRET#<nick>` / `SECRET#<NAME>`) a fingerprint:
 * the value's length in bytes, a rolling hash of it (31 bits, to find candidate places fast) and a salted SHA-256 (to
 * confirm one). The deployer reads only fingerprints, never a value (it has no SSM read): it slides a window of each
 * stored length over every file, and where the rolling hash matches it compares the salted SHA-256 of those bytes.
 * Linear in the files' size for each distinct length (an app holds at most 20 secrets).
 *
 * Values shorter than MIN_CHECKED_SECRET_BYTES get no fingerprint: a short password ("hello123" is the shortest checked)
 * would match ordinary code and refuse good builds.
 */
import { createHash, randomBytes } from "node:crypto";

/** Values of fewer bytes than this are not looked for in files (decision "(3.32) Deploy check by hash"). */
export const MIN_CHECKED_SECRET_BYTES = 8;
/** The rolling hash: base 257, modulo the prime 2^31 - 1 (products stay below 2^53, so plain numbers are exact). */
const BASE = 257;
const MODULUS = 2_147_483_647;
/** The salt's length in bytes. */
export const SALT_BYTES = 16;

/** What the table keeps of a value (never the value). */
export interface SecretFingerprint {
  /** The value's length in UTF-8 bytes. */
  bytes: number;
  /** The rolling hash of the value's bytes (0 to 2^31 - 2). */
  window: number;
  /** Hex of SALT_BYTES random bytes. */
  salt: string;
  /** Hex SHA-256 of the salt's bytes followed by the value's bytes. */
  hash: string;
}

export interface NamedFingerprint extends SecretFingerprint {
  name: string;
}

function rolling(bytes: Uint8Array, start: number, length: number): number {
  let h = 0;
  for (let i = start; i < start + length; i++) h = (h * BASE + (bytes[i] ?? 0)) % MODULUS;
  return h;
}

function saltedHash(salt: Buffer, bytes: Uint8Array): string {
  return createHash("sha256").update(salt).update(bytes).digest("hex");
}

/** The fingerprint of a value, or undefined for a value too short to look for. `salt` is for tests. */
export function fingerprintOf(value: string, salt: Buffer = randomBytes(SALT_BYTES)): SecretFingerprint | undefined {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length < MIN_CHECKED_SECRET_BYTES) return undefined;
  return { bytes: bytes.length, window: rolling(bytes, 0, bytes.length), salt: salt.toString("hex"), hash: saltedHash(salt, bytes) };
}

/** A fingerprint read back from the table: whole and well formed, or undefined (an older item, or a broken one). */
export function readFingerprint(name: string, fields: { bytes?: unknown; window?: unknown; salt?: unknown; hash?: unknown }): NamedFingerprint | undefined {
  const { bytes, window, salt, hash } = fields;
  if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes < MIN_CHECKED_SECRET_BYTES || bytes > 4096) return undefined;
  if (typeof window !== "number" || !Number.isInteger(window) || window < 0 || window >= MODULUS) return undefined;
  if (typeof salt !== "string" || !/^[0-9a-f]{32}$/.test(salt)) return undefined;
  if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) return undefined;
  return { name, bytes, window, salt, hash };
}

/** B^(length - 1) modulo the prime: the weight of the byte leaving the window. */
function leadWeight(length: number): number {
  let w = 1;
  for (let i = 1; i < length; i++) w = (w * BASE) % MODULUS;
  return w;
}

/** The names of the fingerprinted values found in `bytes` (each name once). */
export function secretsIn(bytes: Uint8Array, prints: readonly NamedFingerprint[]): string[] {
  const found = new Set<string>();
  const byLength = new Map<number, NamedFingerprint[]>();
  for (const print of prints) byLength.set(print.bytes, [...(byLength.get(print.bytes) ?? []), print]);
  for (const [length, group] of byLength) {
    if (bytes.length < length) continue;
    const salts = group.map((print) => Buffer.from(print.salt, "hex"));
    const weight = leadWeight(length);
    let h = rolling(bytes, 0, length);
    for (let start = 0; ; start++) {
      group.forEach((print, i) => {
        if (print.window === h && !found.has(print.name) && saltedHash(salts[i] as Buffer, bytes.subarray(start, start + length)) === print.hash) found.add(print.name);
      });
      const end = start + length;
      if (end >= bytes.length) break;
      h = (h - (((bytes[start] ?? 0) * weight) % MODULUS) + MODULUS) % MODULUS;
      h = (h * BASE + (bytes[end] ?? 0)) % MODULUS;
    }
  }
  return [...found];
}

/** The reason stored on a refused build: the secret's name and where it was found, never the value. */
export function secretInFileReason(name: string): string {
  return `holds the value of the secret ${name}. A secret's value never goes in a file (the repository is public): server code reads it from its environment (process.env.${name} in Node.js, os.environ["${name}"] in Python), and the page asks the server code.`;
}

/** Every (file, secret) where a file holds a stored value. */
export function secretsInFiles(files: readonly { path: string; kind?: string; bytes: Uint8Array }[], prints: readonly NamedFingerprint[]): { file: string; name: string }[] {
  if (prints.length === 0) return [];
  const found: { file: string; name: string }[] = [];
  for (const file of files) {
    if (file.kind !== undefined && file.kind !== "file") continue;
    for (const name of secretsIn(file.bytes, prints)) found.push({ file: file.path, name });
  }
  return found;
}
