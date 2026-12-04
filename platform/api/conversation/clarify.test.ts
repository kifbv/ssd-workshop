// Ticket 1.8 (Step 1: Clarify): the ready marker, the page's history route and Write my spec.
import { describe, expect, it } from "vitest";
import type { HttpRequest, HttpResponse } from "../http.js";
import { SESSION_COOKIE } from "../session/session.js";
import { MODEL_ID } from "../settings.js";
import { answerMessage, CLARIFY_PROMPT_VERSION, CLARIFY_SYSTEM_PROMPT, parseReadyMarker, READY_MARKER } from "./answer.js";
import {
  handleConversationRequest,
  HISTORY_ROUTE,
  MESSAGES,
  POLL_ROUTE,
  SEND_ROUTE,
  shapeHistory,
  STEP_ROUTE,
  type ConversationDeps,
  type ConversationLogEntry,
} from "./conversation.js";
import { FakeBuildQueue, FakeConversationTable, FakeModel, FakeQueue } from "./fakes.js";
import { FAILURE_REPLY, HISTORY_PAGE_LIMIT, jobBody, parseJob, STALE_PENDING_SECONDS, type ListedItem } from "./state.js";
import { processJob, type WorkerDeps } from "./worker.js";

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("missing value");
  return value;
}

const START = new Date("2026-11-23T10:00:00.000Z");
const START_S = START.getTime() / 1000;
const token = (n: number): string => Buffer.alloc(32, n).toString("base64url");
const MINE = token(1);
const THEIRS = token(2);
const NEWBIE = token(3);

function setup() {
  const table = new FakeConversationTable();
  table.addParticipant("me-1", "Ada", MINE, START_S + 3600);
  table.addParticipant("other-2", "Bob", THEIRS, START_S + 3600);
  table.addParticipant("new-3", undefined, NEWBIE, START_S + 3600, "nickname");
  const queue = new FakeQueue();
  const model = new FakeModel();
  let clock = START;
  let counter = 0;
  const logs: ConversationLogEntry[] = [];
  const deps: ConversationDeps = {
    sessions: table,
    store: table,
    editLinks: table.appTokens,
    queue,
    now: () => clock,
    randomBytes: (n) => Buffer.alloc(n, ++counter),
    log: (e) => logs.push(e),
  };
  const workerDeps: WorkerDeps = { store: table, model, modelId: MODEL_ID, builds: new FakeBuildQueue(), held: queue, now: () => clock, log: () => undefined, sleep: async () => undefined };
  const advance = (seconds: number) => {
    clock = new Date(clock.getTime() + seconds * 1000);
  };
  const drain = async () => {
    while (queue.sent.length > 0) await processJob(parseJob(jobBody(must(queue.sent.shift()))), workerDeps);
  };
  const call = (request: HttpRequest) => handleConversationRequest(request, deps);
  /** Sends a message as `t` and lets the worker answer it with `reply` (after an on-path verdict). */
  const exchange = async (text: string, reply: string, t = MINE) => {
    const id = json(await call(send(text, t)))["id"] as string;
    model.push({ text: reply, inputTokens: 10, outputTokens: 10 });
    await drain();
    advance(5);
    return id;
  };
  return { table, queue, model, logs, deps, advance, drain, call, exchange, now: () => clock };
}

const cookie = (t: string) => [`${SESSION_COOKIE}=${t}`];
const send = (text: string, t: string = MINE): HttpRequest => ({
  routeKey: SEND_ROUTE,
  cookies: cookie(t),
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ text }),
});
const historyOf = (t: string = MINE): HttpRequest => ({ routeKey: HISTORY_ROUTE, cookies: cookie(t) });
const writeSpec = (t: string = MINE, body: unknown = { step: "spec" }, contentType = "application/json"): HttpRequest => ({
  routeKey: STEP_ROUTE,
  cookies: cookie(t),
  headers: { "content-type": contentType },
  body: JSON.stringify(body),
});
const json = (res: HttpResponse): Record<string, unknown> => JSON.parse(res.body ?? "") as Record<string, unknown>;

const QUESTIONS = "A run tracker for you.\n1. Who will use it?\n2. What do you log?\n3. Which totals matter?";
const OFFER = `You want a run log for yourself with weekly totals. I have enough to write your spec: press "Write my spec" when you are ready.\n${READY_MARKER}`;

describe("the ready marker (clarify-v2 and later)", () => {
  it("strips the marker from the reply and reports the offer", () => {
    expect(parseReadyMarker(OFFER)).toEqual({
      text: 'You want a run log for yourself with weekly totals. I have enough to write your spec: press "Write my spec" when you are ready.',
      offersSpec: true,
    });
    expect(parseReadyMarker(QUESTIONS)).toEqual({ text: QUESTIONS, offersSpec: false });
    // Tolerates small variations of the marker, anywhere in the text.
    expect(parseReadyMarker("Ready! [ready for spec] Press the button.")).toEqual({ text: "Ready!  Press the button.", offersSpec: true });
    expect(parseReadyMarker("Done.\n[ READY_FOR_SPEC ]\n")).toEqual({ text: "Done.", offersSpec: true });
  });

  it("asks for numbered questions about a new idea, follows a changed idea and names the marker in the prompt", () => {
    expect(CLARIFY_PROMPT_VERSION).toBe("clarify-v9");
    expect(CLARIFY_SYSTEM_PROMPT).toContain("3 to 5 questions as a numbered list");
    expect(CLARIFY_SYSTEM_PROMPT).toContain("drop the old idea completely");
    expect(CLARIFY_SYSTEM_PROMPT).toContain(`end your reply with this exact line on its own: ${READY_MARKER}`);
    expect(CLARIFY_SYSTEM_PROMPT).toContain('"Write my spec"');
  });

  it("helps shape any idea: outside services with or without keys, named by account only, never a technical question (clarify-v8, ticket 3.29; was clarify-v4's keyless services only)", () => {
    expect(CLARIFY_SYSTEM_PROMPT).toContain("Any idea is welcome");
    expect(CLARIFY_SYSTEM_PROMPT).toContain("Never turn an idea down or make it smaller because of how it would be built");
    expect(CLARIFY_SYSTEM_PROMPT).toContain("use any outside service (free or paid, with or without a key or an account)");
    expect(CLARIFY_SYSTEM_PROMPT).toContain("you may ask in one of your numbered questions which account or service they want to use, by its name only");
    expect(CLARIFY_SYSTEM_PROMPT).toContain("Never ask about addresses, APIs or other technical details");
    expect(CLARIFY_SYSTEM_PROMPT).not.toContain("Apps cannot use services that need a key");
    expect(CLARIFY_SYSTEM_PROMPT).not.toContain("too big");
    // Infrastructure is on-path: the workshop runs what the app needs.
    expect(CLARIFY_SYSTEM_PROMPT).toContain("say in one short sentence that the workshop provides and runs what the app needs");
  });

  it("says where real-world figures can come from: a public source loaded while the app runs, or labelled approximate (clarify-v9, ticket 3.35)", () => {
    expect(CLARIFY_SYSTEM_PROMPT).toContain("When the idea shows real-world figures (statistics, science, history, rankings), say in plain words where they can come from");
    expect(CLARIFY_SYSTEM_PROMPT).toContain('a short list of figures written by hand and labelled "approximate" in the app');
    expect(CLARIFY_SYSTEM_PROMPT).toContain("Never promise figures worked out from large raw datasets");
    // The French case answered with an impersonal "on" in 2 of 4 runs on clarify-v8 too: the reply speaks to the participant.
    expect(CLARIFY_SYSTEM_PROMPT).toContain('speaking to the participant directly ("you", "vous" in French), also in your questions');
  });

  it("sends secret values to the Secrets form and never repeats them (clarify-v8, ticket 3.29)", () => {
    expect(CLARIFY_SYSTEM_PROMPT).toContain("its key or password will go in the Secrets form on the workshop page, never in this chat");
    expect(CLARIFY_SYSTEM_PROMPT).toContain("never repeat it, not even in part: tell them to type it in the Secrets form on the workshop page instead, where it never goes through the AI");
  });

  it("knows apps send emails to colleagues, keep data per person behind a sign-in, and never take money (clarify-v8, ticket 3.29; was clarify-v5's in-page version)", () => {
    expect(CLARIFY_SYSTEM_PROMPT).toContain("apps can send emails from the workshop's own sender to colleagues on the workshop's list or with the company's email address, up to 50 a day");
    expect(CLARIFY_SYSTEM_PROMPT).not.toContain("offer a version people read on the app's own page instead");
    expect(CLARIFY_SYSTEM_PROMPT).toContain("Never ask for anyone's email address or phone number in the chat");
    expect(CLARIFY_SYSTEM_PROMPT).toContain("the workshop keeps it for the app, in the workshop's own storage; nothing stays only on the participant's phone or browser");
    expect(CLARIFY_SYSTEM_PROMPT).toContain("Without a sign-in of its own, everyone who has the app's link (its address) sees the same information and can change it; with one, each person sees and keeps their own");
    expect(CLARIFY_SYSTEM_PROMPT).toContain("Never promise that anything stays only on their phone");
    expect(CLARIFY_SYSTEM_PROMPT).toContain("The one thing apps never do is take money");
    expect(CLARIFY_SYSTEM_PROMPT).toContain("offer the same app without payments");
    expect(CLARIFY_SYSTEM_PROMPT).toContain("always reply in the language the participant writes in");
    expect(CLARIFY_SYSTEM_PROMPT).not.toContain("plain English");
    expect(CLARIFY_SYSTEM_PROMPT).toContain("Never discuss hosting, programming languages or code");
  });

  it("knows apps keep photos, voice messages and videos, and reminds once about people and confidential papers (clarify-v8; 3.20's reminder kept)", () => {
    expect(CLARIFY_SYSTEM_PROMPT).toContain("apps can take a photo with the phone's camera or pick one from the phone, record voice messages and keep videos and other files");
    expect(CLARIFY_SYSTEM_PROMPT).not.toContain("Apps cannot keep videos");
    expect(CLARIFY_SYSTEM_PROMPT).toContain("your reply must say, right after your restatement, in one short sentence in the participant's language, that anyone with the app's link can see the photos, so it is best not to photograph people or confidential papers");
    expect(CLARIFY_SYSTEM_PROMPT).toContain("never say it needs a login of its own unless they ask for privacy");
    expect(CLARIFY_SYSTEM_PROMPT).toContain("if an earlier reply already said it, do not say it again");
  });

  it("lets apps use AI for anything, may offer it once, and still never asks about small details or looks (clarify-v8, ticket 3.29; was clarify-v7's four tasks)", () => {
    expect(CLARIFY_SYSTEM_PROMPT).toContain("AI: apps may use AI for anything");
    expect(CLARIFY_SYSTEM_PROMPT).toContain("Should the AI suggest tags for each photo, which you can keep or change?");
    expect(CLARIFY_SYSTEM_PROMPT).toContain("offer it only once, and when they say no, the app has no AI");
    expect(CLARIFY_SYSTEM_PROMPT).not.toContain("four tasks only");
    expect(CLARIFY_SYSTEM_PROMPT).not.toContain("business cards");
    expect(CLARIFY_SYSTEM_PROMPT).toContain("Never ask about small details (units, the first day of the week, whether old entries are kept, wording, colours, looks, sorting, edge cases)");
    expect(CLARIFY_SYSTEM_PROMPT).toContain("Never invent personal data about real people");
  });

  it("treats a reply that is only the marker as empty (the worker then fails it with the neutral reply)", async () => {
    const model = new FakeModel([{ text: READY_MARKER, inputTokens: 1, outputTokens: 1 }]);
    await expect(answerMessage(model, "clarify", [], "hi")).rejects.toMatchObject({ name: "EmptyAnswer" });
  });

  it("stores the reply without the marker and with offersSpec, and records the prompt version", async () => {
    const s = setup();
    await s.exchange("a run tracker", QUESTIONS);
    await s.exchange("just me, distance and time, weekly totals, no maps", OFFER);
    const replies = [...must(s.table.replies.get("me-1")).values()];
    expect(replies.map((r) => r.offersSpec)).toEqual([undefined, true]);
    expect(replies[1]?.text).not.toContain("READY");
    expect(replies.map((r) => r.promptVersion)).toEqual(["clarify-v9", "clarify-v9"]);
    // The history sent to the model holds the stored text, never the marker.
    s.model.push({ text: "Sure.", inputTokens: 1, outputTokens: 1 });
    await s.call(send("one more thing"));
    await s.drain();
    expect(JSON.stringify(s.model.requests.at(-1)?.messages)).not.toContain("READY");
  });
});

describe("criterion 4: GET /api/conversation shows the conversation so far", () => {
  it("WHEN the page is reloaded THEN the caller's own conversation comes back in order, with the step and the offer", async () => {
    const s = setup();
    const first = await s.exchange("a run tracker", QUESTIONS);
    const second = await s.exchange("just me, weekly totals", OFFER);
    const res = await s.call(historyOf());
    expect(res.statusCode).toBe(200);
    expect(res.headers).toMatchObject({ "content-type": "application/json", "cache-control": "no-store" });
    expect(json(res)).toEqual({
      step: "clarify",
      state: "open",
      messages: [
        { id: first, author: "participant", text: "a run tracker", step: "clarify", status: "done" },
        { id: `${first}-r`, author: "assistant", text: QUESTIONS, step: "clarify" },
        { id: second, author: "participant", text: "just me, weekly totals", step: "clarify", status: "done" },
        { id: `${second}-r`, author: "assistant", text: parseReadyMarker(OFFER).text, step: "clarify", offersSpec: true },
      ],
      // Ticket 3.3: the $5 budget less the four calls' few cents, rounded down to whole cents.
      budgetLeft: 9.99,
    });
    expect(s.logs.at(-1)).toEqual({ event: "conversation", route: "history", outcome: "ok" });
  });

  it("names the message in flight while it is pending, so the page polls it; ticket 3.40: a flagged one is shown but never in flight", async () => {
    const s = setup();
    expect(json(await s.call(historyOf()))).toEqual({ step: "clarify", state: "open", messages: [], budgetLeft: 10 });
    const id = json(await s.call(send("a quiz about our office plants")))["id"] as string;
    expect(json(await s.call(historyOf()))).toMatchObject({ state: "open", pendingId: id, messages: [{ id, status: "pending" }] });
    // A message flagged before ticket 3.39 (old data) still shows as flagged, with no reply; since ticket 3.40 the
    // conversation reads as open with nothing in flight, so the page lets the participant write again.
    s.queue.sent.length = 0;
    s.table.seedFlagged("me-1", id, { reason: "unsure", suggestion: "" });
    const body = json(await s.call(historyOf()));
    expect(body).toMatchObject({ state: "open", messages: [{ id, status: "flagged" }] });
    expect(body["pendingId"]).toBeUndefined();
    expect(body["messages"]).toHaveLength(1);
  });

  it("shows a declined message with its one-sentence reply, and a stale pending one as failed with the neutral reply", async () => {
    const s = setup();
    // A message declined before ticket 3.39 (old data) still shows as before.
    const declined = json(await s.call(send("mine bitcoin")))["id"] as string;
    s.queue.sent.length = 0;
    s.table.seedDeclined("me-1", declined, "Sorry, that's outside what we can build in this workshop, but how about a habit tracker instead?", s.now().toISOString());
    s.advance(5);
    const stale = json(await s.call(send("a recipe list")))["id"] as string;
    s.queue.sent.length = 0;
    s.advance(STALE_PENDING_SECONDS + 1);
    const body = json(await s.call(historyOf()));
    expect(body["pendingId"]).toBeUndefined();
    expect(body["messages"]).toEqual([
      { id: declined, author: "participant", text: "mine bitcoin", step: "clarify", status: "declined" },
      { id: `${declined}-r`, author: "assistant", text: expect.stringContaining("a habit tracker") as unknown, step: "clarify" },
      { id: stale, author: "participant", text: "a recipe list", step: "clarify", status: "failed" },
      { id: `${stale}-r`, author: "assistant", text: FAILURE_REPLY, step: "clarify" },
    ]);
  });

  it("returns the last 50 messages and replies only", async () => {
    const s = setup();
    for (let i = 0; i < 30; i++) await s.exchange(`answer ${String(i).padStart(2, "0")}`, `reply ${i}`);
    const messages = json(await s.call(historyOf()))["messages"] as { text: string }[];
    expect(HISTORY_PAGE_LIMIT).toBe(50);
    expect(messages).toHaveLength(50);
    expect(messages[0]?.text).toBe("answer 05");
    expect(messages.at(-1)?.text).toBe("reply 29");
  });

  it("needs a session (401) and shows a participant only their own conversation", async () => {
    const s = setup();
    await s.exchange("my secret idea about llamas", QUESTIONS);
    await s.exchange("Bob's idea about kites", "Who flies them?", THEIRS);
    for (const req of [historyOf(token(9)), { routeKey: HISTORY_ROUTE }]) expect((await s.call(req)).statusCode).toBe(401);
    const theirs = JSON.stringify(json(await s.call(historyOf(THEIRS))));
    expect(theirs).toContain("kites");
    expect(theirs).not.toContain("llamas");
    const mine = JSON.stringify(json(await s.call(historyOf())));
    expect(mine).toContain("llamas");
    expect(mine).not.toContain("kites");
  });

  it("answers a table failure 500 without details", async () => {
    const s = setup();
    s.table.conversationFailOn = "listItems";
    const res = await s.call(historyOf());
    expect(res.statusCode).toBe(500);
    expect(s.logs.at(-1)).toEqual({ event: "conversation", route: "history", outcome: "failed", error: "InternalServerError" });
  });
});

describe("shapeHistory", () => {
  it("keeps a reply whose message fell outside the window, and names no pending id for a message that is not in flight", () => {
    const items: ListedItem[] = [
      { author: "assistant", replyTo: "m-0", text: "old reply", offersSpec: false },
      { author: "participant", id: "m-1", step: "clarify", text: "hello", status: "pending", pendingSince: 100 },
    ];
    expect(shapeHistory("clarify", items, { state: "open" }, 110)).toEqual({
      step: "clarify",
      state: "open",
      messages: [
        { id: "m-0-r", author: "assistant", text: "old reply" },
        { id: "m-1", author: "participant", text: "hello", step: "clarify", status: "pending" },
      ],
    });
    expect(shapeHistory("clarify", items, { state: "open", pendingId: "m-1" }, 110).pendingId).toBe("m-1");
  });
});

describe("criterion 5: Write my spec moves the participant to step 2", () => {
  it("WHEN the participant presses Write my spec THEN their step becomes spec, and GET /api/me's step follows", async () => {
    const s = setup();
    await s.exchange("a run tracker", QUESTIONS);
    const res = await s.call(writeSpec());
    expect(res.statusCode).toBe(200);
    // Ticket 1.9: the request for the first spec version is queued too.
    expect(json(res)).toEqual({ step: "spec", id: expect.any(String) as unknown });
    expect(s.table.profiles.get("me-1")?.step).toBe("spec");
    // Ticket 3.2: the step change records its time.
    expect(s.table.profiles.get("me-1")?.stepSince).toBe(s.now().toISOString());
    expect(json(await s.call(historyOf()))["step"]).toBe("spec");
    // Pressed twice: still fine.
    expect((await s.call(writeSpec())).statusCode).toBe(200);
    expect(s.logs.at(-1)).toEqual({ event: "conversation", route: "step", outcome: "ok" });
    // Another participant is untouched.
    expect(s.table.profiles.get("other-2")?.step).toBe("clarify");
  });

  it("refuses before any answered exchange (too-early), while a message is pending (busy) or flagged (waiting)", async () => {
    const s = setup();
    const early = await s.call(writeSpec());
    expect(early.statusCode).toBe(409);
    expect(json(early)).toEqual({ reason: "too-early", message: MESSAGES["too-early"] });
    // Only a declined exchange (stored before ticket 3.39) is not an answered one.
    const declined = json(await s.call(send("mine bitcoin")))["id"] as string;
    s.queue.sent.length = 0;
    s.table.seedDeclined("me-1", declined, "Sorry.", s.now().toISOString());
    s.advance(5);
    expect(json(await s.call(writeSpec()))["reason"]).toBe("too-early");

    await s.exchange("a run tracker", QUESTIONS);
    const inFlight = json(await s.call(send("just me")))["id"] as string;
    expect(json(await s.call(writeSpec()))).toEqual({ reason: "busy", message: MESSAGES.busy });
    s.queue.sent.length = 0;
    // Ticket 3.40: a message flagged before ticket 3.39 no longer holds the participant back.
    s.table.seedFlagged("me-1", inFlight, { reason: "unsure", suggestion: "" });
    expect((await s.call(writeSpec())).statusCode).toBe(200);
    expect(s.table.profiles.get("me-1")?.step).toBe("spec");
  });

  it("lets the participant move on when the only message in flight went stale", async () => {
    const s = setup();
    await s.exchange("a run tracker", QUESTIONS);
    await s.call(send("just me"));
    s.queue.sent.length = 0;
    s.advance(STALE_PENDING_SECONDS + 1);
    expect((await s.call(writeSpec())).statusCode).toBe(200);
  });

  it("checks the body, the content type, the nickname and the step", async () => {
    const s = setup();
    await s.exchange("a run tracker", QUESTIONS);
    for (const body of [{}, { step: "approved" }, { step: "clarify" }, "spec"]) {
      const res = await s.call(writeSpec(MINE, body));
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(json(res)).toEqual({ message: MESSAGES["invalid-step"] });
    }
    expect((await s.call(writeSpec(MINE, { step: "spec" }, "text/plain"))).statusCode).toBe(415);
    expect(json(await s.call(writeSpec(NEWBIE)))["reason"]).toBe("no-nickname");
    s.table.profiles.set("me-1", { ...must(s.table.profiles.get("me-1")), step: "approved" });
    expect(json(await s.call(writeSpec()))).toEqual({ reason: "wrong-step", message: MESSAGES["wrong-step"] });
    expect(s.table.profiles.get("me-1")?.step).toBe("approved");
  });

  it("needs a session (401) and moves only the caller", async () => {
    const s = setup();
    await s.exchange("a run tracker", QUESTIONS);
    for (const req of [writeSpec(token(9)), { routeKey: STEP_ROUTE, headers: { "content-type": "application/json" }, body: '{"step":"spec"}' }]) {
      expect((await s.call(req)).statusCode).toBe(401);
    }
    // Bob has no answered exchange of his own: Ada's does not count for him.
    expect(json(await s.call(writeSpec(THEIRS)))["reason"]).toBe("too-early");
    expect(s.table.profiles.get("me-1")?.step).toBe("clarify");
    expect(s.table.profiles.get("other-2")?.step).toBe("clarify");
  });

  it("still polls a message by id after the move (the poll route is unchanged)", async () => {
    const s = setup();
    const id = await s.exchange("a run tracker", QUESTIONS);
    await s.call(writeSpec());
    expect(json(await s.call({ routeKey: POLL_ROUTE, cookies: cookie(MINE), pathParameters: { id } }))).toEqual({ id, status: "done", reply: QUESTIONS });
  });
});
