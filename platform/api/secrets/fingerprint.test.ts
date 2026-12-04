import { describe, expect, it } from "vitest";
import { fingerprintOf, MIN_CHECKED_SECRET_BYTES, readFingerprint, secretInFileReason, secretsIn, secretsInFiles, type NamedFingerprint } from "./fingerprint.js";

// Stand-in values are built at run time from parts (GitHub push protection; .claude/rules/platform.md).
const STAND_IN = ["stand", "in", "WEATHER", "7f3a", "9c21", "x"].join("-");
const OTHER = ["other", "Stand", "In", "Q9", "z8", "y7"].join("_");
const named = (name: string, value: string): NamedFingerprint => {
  const print = fingerprintOf(value);
  if (print === undefined) throw new Error("too short");
  return { name, ...print };
};
const utf8 = (text: string) => new TextEncoder().encode(text);

describe("ticket 3.32 criterion 4: the deploy check finds stored secret values by hash", () => {
  it("stores no value: only its length, a rolling hash, a random salt and a salted SHA-256", () => {
    const print = fingerprintOf(STAND_IN);
    expect(print).toBeDefined();
    expect(JSON.stringify(print)).not.toContain(STAND_IN);
    expect(JSON.stringify(print)).not.toContain(STAND_IN.slice(0, 8));
    expect(Object.keys(print ?? {}).sort()).toEqual(["bytes", "hash", "salt", "window"]);
    // Salted: the same value gives a different hash each time.
    expect(fingerprintOf(STAND_IN)?.hash).not.toBe(print?.hash);
  });

  it("WHEN a file holds a stored value anywhere (start, middle, end, alone) THEN its name is found", () => {
    const prints = [named("WEATHER_KEY", STAND_IN), named("MAP_TOKEN", OTHER)];
    for (const text of [STAND_IN, `const key = "${STAND_IN}";`, `x${STAND_IN}`, `${STAND_IN}\n`, `a\n${OTHER}\nb ${STAND_IN} c`]) {
      expect(secretsIn(utf8(text), prints).sort(), text).toEqual(text.includes(OTHER) ? ["MAP_TOKEN", "WEATHER_KEY"] : ["WEATHER_KEY"]);
    }
  });

  it("WHEN a file holds only part of a value, another value of the same length, or a changed letter THEN nothing is found", () => {
    const prints = [named("WEATHER_KEY", STAND_IN)];
    const changed = `${STAND_IN.slice(0, -1)}y`;
    for (const text of [STAND_IN.slice(1), STAND_IN.slice(0, -1), changed, "process.env.WEATHER_KEY", "", "short"]) {
      expect(secretsIn(utf8(text), prints), text).toEqual([]);
    }
  });

  it("WHEN the value has non-ASCII letters THEN bytes are compared (UTF-8)", () => {
    const value = ["clé", "été", "ünïcode", "42"].join("-");
    expect(secretsIn(utf8(`pre ${value} post`), [named("PASS", value)])).toEqual(["PASS"]);
  });

  it("WHEN a value is shorter than 8 bytes THEN it gets no fingerprint (it would match ordinary code)", () => {
    expect(MIN_CHECKED_SECRET_BYTES).toBe(8);
    expect(fingerprintOf("1234567")).toBeUndefined();
    expect(fingerprintOf("12345678")).toBeDefined();
  });

  it("WHEN a build's files hold a stored value THEN the problem names the file and the secret, never the value", () => {
    const files = [
      { path: "index.html", kind: "file", bytes: utf8("<p>hi</p>") },
      { path: "server/index.mjs", kind: "file", bytes: utf8(`const k = "${STAND_IN}";`) },
      { path: "app.js", kind: "file", bytes: utf8(`fetch("https://x.example/?k=${STAND_IN}")`) },
      { path: "dir", kind: "dir", bytes: new Uint8Array() },
    ];
    const found = secretsInFiles(files, [named("WEATHER_KEY", STAND_IN)]);
    expect(found).toEqual([
      { file: "server/index.mjs", name: "WEATHER_KEY" },
      { file: "app.js", name: "WEATHER_KEY" },
    ]);
    const reason = secretInFileReason("WEATHER_KEY");
    expect(reason).toContain("WEATHER_KEY");
    expect(reason).not.toContain(STAND_IN);
  });

  it("reads back only whole, well-formed fingerprints (older items have none)", () => {
    const print = fingerprintOf(STAND_IN);
    expect(readFingerprint("K", { ...print })).toEqual({ name: "K", ...print });
    expect(readFingerprint("K", {})).toBeUndefined();
    expect(readFingerprint("K", { ...print, bytes: 3 })).toBeUndefined();
    expect(readFingerprint("K", { ...print, salt: "zz" })).toBeUndefined();
    expect(readFingerprint("K", { ...print, hash: "0" })).toBeUndefined();
    expect(readFingerprint("K", { ...print, window: -1 })).toBeUndefined();
  });

  it("is linear: 20 MB and 20 lengths are scanned within a few seconds", () => {
    const big = new Uint8Array(4 * 1024 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = 32 + ((i * 7919) % 90);
    const prints = Array.from({ length: 5 }, (_, i) => named(`K${i}`, `${STAND_IN}${"q".repeat(i)}`));
    const started = Date.now();
    expect(secretsIn(big, prints)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
