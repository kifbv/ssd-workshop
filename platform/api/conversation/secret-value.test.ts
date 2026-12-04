// Ticket 3.31 criterion 1 (closes the 3.29 gap): a key, a password or a token typed in a message (steps 1, 2 and 4) or
// in step 4's edited spec is refused by the route before anything is read, stored or queued for the AI worker (so no
// model call can see it), and only the outcome is logged. Ordinary messages pass. Run on the in-memory table and queue.
import { describe, expect, it } from "vitest";
import { checkApp } from "../build/check.js";
import type { HttpRequest, HttpResponse } from "../http.js";
import { SESSION_COOKIE } from "../session/session.js";
import { SECRET_TEXTS } from "../workshop/texts.js";
import { CHANGE_EDIT_ROUTE, handleConversationRequest, SEND_ROUTE, type ConversationDeps, type ConversationLogEntry } from "./conversation.js";
import { FakeConversationTable, FakeQueue, FIVE_AND_FIVE } from "./fakes.js";

const START = new Date("2026-12-03T10:00:00.000Z");
const START_S = START.getTime() / 1000;
const token = (n: number): string => Buffer.alloc(32, n).toString("base64url");
const CLARIFY = token(1);
const SPEC_STEP = token(2);
const LIVE = token(3);
const BUILD = "2026-12-03T09-00-00-000Z-0101010101010101";
// Built at run time from short parts (no key-like literal in the repository).
const KEY = ["Zq7W", "m4Tx", "9Ln2", "Kp8R", "v3Hs", "6Jd1"].join("");

const SPEC = `# Weather board

\`\`\`mermaid
flowchart TD
  home[Home] -->|reads| weather[Weather service]
\`\`\`

## What it does
Today's weather.

## Screens
- Home: the forecast.

## Data it keeps
- Nothing.

## Secrets
- WEATHER_KEY: the key of your OpenWeather account.`;

function setup() {
  const table = new FakeConversationTable();
  table.settingsItem = { ...FIVE_AND_FIVE };
  table.addParticipant("c-1", "Clara", CLARIFY, START_S + 3600, "clarify");
  table.addParticipant("s-2", "Sam", SPEC_STEP, START_S + 3600, "spec");
  table.addParticipant("l-3", "Lea", LIVE, START_S + 3600, "building");
  table.conversations.set("s-2", { state: "open", latestSpecVersion: 1 });
  table.specs.set("s-2", [{ version: 1, text: SPEC, messageId: "m", createdAt: "x" }]);
  table.conversations.set("l-3", { state: "open", latestSpecVersion: 1, approvedSpecVersion: 1, buildId: BUILD });
  table.specs.set("l-3", [{ version: 1, text: SPEC, messageId: "m", createdAt: "x", approvedAt: "x" }]);
  table.builds.set(BUILD, { buildId: BUILD, nickname: "Lea", participantId: "l-3", status: "live", createdAt: "x", updatedAt: "x" });
  const queue = new FakeQueue();
  const logs: ConversationLogEntry[] = [];
  let counter = 0;
  const deps: ConversationDeps = {
    sessions: table,
    store: table,
    editLinks: table.appTokens,
    queue,
    now: () => START,
    randomBytes: (n) => Buffer.alloc(n, ++counter),
    log: (e) => logs.push(e),
  };
  const call = (request: HttpRequest): Promise<HttpResponse> => handleConversationRequest(request, deps);
  const stored = (): string => JSON.stringify({ messages: [...table.messages.values()].map((m) => [...m.values()]), specs: [...table.specs.values()], conversations: [...table.conversations.values()] });
  return { table, queue, logs, call, stored };
}

const message = (t: string, text: string): HttpRequest => ({
  routeKey: SEND_ROUTE,
  cookies: [`${SESSION_COOKIE}=${t}`],
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ text }),
});
const edit = (text: string): HttpRequest => ({
  routeKey: CHANGE_EDIT_ROUTE,
  cookies: [`${SESSION_COOKIE}=${LIVE}`],
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ version: 1, text }),
});

describe("a key typed in the conversation (ticket 3.31, criterion 1)", () => {
  it.each([
    ["step 1", CLARIFY, `A weather board. My OpenWeather key is ${KEY}.`],
    ["step 2", SPEC_STEP, `Here is the key: ${KEY}`],
    ["step 4", LIVE, `Use this key for the forecast ${KEY} please`],
    ["step 4, a password", LIVE, "Send the emails with mot de passe : " + ["Sole", "il2024"].join("")],
  ])("WHEN a participant sends one at %s THEN it is refused (422) before storage or any AI call", async (_step, t, text) => {
    const s = setup();
    const before = s.stored();
    const answer = await s.call(message(t, text));
    expect(answer.statusCode).toBe(422);
    expect(JSON.parse(answer.body ?? "{}")).toEqual({ message: SECRET_TEXTS.refusedInChat, reason: "secret-value" });
    expect(s.stored()).toBe(before);
    expect(s.queue.sent).toEqual([]);
    expect(s.logs).toEqual([{ event: "conversation", route: "send", outcome: "secret-value" }]);
    expect(JSON.stringify(s.logs)).not.toContain(KEY);
  });

  it("WHEN the edited spec of step 4 holds a value THEN Rebuild with my edits refuses it the same way", async () => {
    const s = setup();
    const before = s.stored();
    const answer = await s.call(edit(SPEC.replace("- WEATHER_KEY: the key of your OpenWeather account.", `- WEATHER_KEY: ${KEY}`)));
    expect(answer.statusCode).toBe(422);
    expect(s.stored()).toBe(before);
    expect(s.queue.sent).toEqual([]);
    expect(s.logs).toEqual([{ event: "conversation", route: "change-edit", outcome: "secret-value" }]);
  });

  // Invisible characters a copy can carry: a zero-width space and a soft hyphen, each inside the key.
  const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b);
  const SOFT_HYPHEN = String.fromCodePoint(0xad);
  // Default-ignorable but not format characters (3.31 try 3): invisible too.
  const GRAPHEME_JOINER = String.fromCodePoint(0x34f);
  const VARIATION_SELECTOR = String.fromCodePoint(0xfe0f);
  const HANGUL_FILLER = String.fromCodePoint(0x3164);
  const KHMER_VOWEL = String.fromCodePoint(0x17b4);
  const hidden = (mark: string): string => KEY.slice(0, 10) + mark + KEY.slice(10);

  it.each([
    ["a zero-width space", ZERO_WIDTH_SPACE],
    ["a soft hyphen", SOFT_HYPHEN],
    ["a combining grapheme joiner", GRAPHEME_JOINER],
    ["a variation selector", VARIATION_SELECTOR],
    ["a Hangul filler", HANGUL_FILLER],
    ["an invisible Khmer vowel", KHMER_VOWEL],
  ])("WHEN a key holds %s inside THEN a message is still refused at steps 1 and 4", async (_mark, mark) => {
    for (const t of [CLARIFY, LIVE]) {
      const s = setup();
      const before = s.stored();
      const answer = await s.call(message(t, `My key is ${hidden(mark)} thanks`));
      expect(answer.statusCode).toBe(422);
      expect(s.stored()).toBe(before);
      expect(s.queue.sent).toEqual([]);
    }
  });

  it.each([
    ["a zero-width space", ZERO_WIDTH_SPACE],
    ["a soft hyphen", SOFT_HYPHEN],
    ["a combining grapheme joiner", GRAPHEME_JOINER],
    ["a variation selector", VARIATION_SELECTOR],
    ["a Hangul filler", HANGUL_FILLER],
    ["an invisible Khmer vowel", KHMER_VOWEL],
  ])("WHEN the edited spec holds a key with %s inside THEN Rebuild with my edits refuses it (the stored text would have it whole)", async (_mark, mark) => {
    const s = setup();
    const before = s.stored();
    const answer = await s.call(edit(SPEC.replace("- WEATHER_KEY: the key of your OpenWeather account.", `- WEATHER_KEY: ${hidden(mark)}`)));
    expect(answer.statusCode).toBe(422);
    expect(JSON.parse(answer.body ?? "{}")).toEqual({ message: SECRET_TEXTS.refusedInChat, reason: "secret-value" });
    expect(s.stored()).toBe(before);
    expect(s.queue.sent).toEqual([]);
    expect(s.logs).toEqual([{ event: "conversation", route: "change-edit", outcome: "secret-value" }]);
  });

  it.each([
    ["step 1", CLARIFY, "A weather board for our office in Toulouse, with the forecast from OpenWeather. I have a key."],
    ["step 2", SPEC_STEP, "I'll type the WEATHER_KEY in the Secrets form. Can the home screen show tomorrow too?"],
    ["step 4", LIVE, "Show the temperature for 2024-12-03 at 14:30 and link to https://www.youtube.com/watch?v=dQw4w9WgXcQ"],
  ])("WHEN an ordinary message is sent at %s THEN it is stored and queued as before", async (_step, t, text) => {
    const s = setup();
    const answer = await s.call(message(t, text));
    expect(answer.statusCode).toBe(202);
    expect(s.queue.sent).toHaveLength(1);
  });

  // Fix after 3.34: a secret named in the current form, its name ending in API_KEY, passes the spec editor and the chat.
  it("WHEN the edited spec names a secret ending in API_KEY in the current form THEN it goes on, and a value after it is still refused", async () => {
    const named = SPEC.replace("- WEATHER_KEY: the key of your OpenWeather account.", "- NASA_API_KEY (the key for NASA's imagery service)");
    const s = setup();
    expect((await s.call(edit(named))).statusCode).toBe(202);
    const t = setup();
    expect((await t.call(message(LIVE, `Please keep this line:\n${named.split("\n").at(-1) ?? ""}`))).statusCode).toBe(202);
    // The deploy check's reason for the old form, pasted in the chat as francky did, passes too.
    const failed = checkApp([{ path: "SPEC.md", kind: "file", bytes: new TextEncoder().encode("## Secrets\n- NASA_API_KEY: the key for NASA's imagery service") }]);
    const problem = failed.problems.find((p) => p.file === "SPEC.md");
    expect(problem?.reason).toContain("(API_KEY)");
    const v = setup();
    expect((await v.call(message(LIVE, `The build failed: SPEC.md, line ${problem?.line ?? 0}: ${problem?.reason ?? ""} What should I do?`))).statusCode).toBe(202);
    for (const line of [`- NASA_API_KEY: ${KEY}`, `- NASA_API_KEY (${KEY})`, "- NASA_API_KEY: " + ["abc123", "def456", "ghi789"].join("")]) {
      const u = setup();
      const before = u.stored();
      const answer = await u.call(edit(SPEC.replace("- WEATHER_KEY: the key of your OpenWeather account.", line)));
      expect(answer.statusCode, line).toBe(422);
      expect(u.stored()).toBe(before);
      expect(u.queue.sent).toEqual([]);
    }
  });

  it("WHEN the edited spec only names its secrets THEN it goes on as before", async () => {
    const s = setup();
    const answer = await s.call(edit(SPEC.replace("## Screens\n- Home: the forecast.", "## Screens\n- Home: the forecast and tomorrow's.")));
    expect(answer.statusCode).toBe(202);
  });
});
