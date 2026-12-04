import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CHAT_TEXTS,
  POLL_INTERVAL_MS,
  budgetLeftText,
  canWriteSpec,
  conversationResult,
  parseConversation,
  pollResult,
  sendResult,
  specOffered,
  stageOf,
  statusResult,
  writeSpecResult,
  type ChatMessage,
} from "./chat.js";
import { MESSAGES } from "./flow.js";

const asked: ChatMessage[] = [
  { id: "m1", author: "participant", text: "a run tracker", status: "done" },
  { id: "m1-r", author: "assistant", text: "1. Who?\n2. What?\n3. When?" },
];

describe("AI budget left (ticket 3.3)", () => {
  it("reads budgetLeft only as a number of dollars from 0, and shows it to the cent", () => {
    const base = { step: "clarify", messages: [] };
    expect(parseConversation({ ...base, budgetLeft: 3.2 })?.budgetLeft).toBe(3.2);
    expect(parseConversation({ ...base, budgetLeft: 0 })?.budgetLeft).toBe(0);
    for (const bad of [-1, "3", null, Number.NaN, Number.POSITIVE_INFINITY]) expect(parseConversation({ ...base, budgetLeft: bad })).toEqual(base);
    expect(budgetLeftText(3.2)).toBe("AI budget left: $3.20");
    expect(budgetLeftText(0)).toBe("AI budget left: $0.00");
    expect(budgetLeftText(4.99)).toBe("AI budget left: $4.99");
  });
});

describe("the workshop paused by the global Stop (ticket 3.5)", () => {
  it("reads paused only as true, on the conversation and on a pending poll", () => {
    const base = { step: "clarify", messages: [] };
    expect(parseConversation({ ...base, paused: true })).toEqual({ ...base, paused: true });
    for (const bad of [false, "true", 1, null]) expect(parseConversation({ ...base, paused: bad })).toEqual(base);
    expect(pollResult({ status: 200, body: { id: "m", status: "pending", paused: true } })).toEqual({ kind: "pending", paused: true });
    expect(pollResult({ status: 200, body: { id: "m", status: "pending", paused: "yes" } })).toEqual({ kind: "pending" });
  });

  it("keeps paused on every poll status (answered too), and reads pausedUnknown only as true", () => {
    expect(pollResult({ status: 200, body: { id: "m", status: "done", reply: "Hi", paused: true } })).toEqual({ kind: "answered", status: "done", reply: "Hi", paused: true });
    expect(pollResult({ status: 200, body: { id: "m", status: "pending", pausedUnknown: true } })).toEqual({ kind: "pending", pausedUnknown: true });
    expect(pollResult({ status: 200, body: { id: "m", status: "pending", pausedUnknown: "true" } })).toEqual({ kind: "pending" });
    const base = { step: "clarify", messages: [] };
    expect(parseConversation({ ...base, pausedUnknown: true })).toEqual({ ...base, pausedUnknown: true });
    for (const bad of [false, "true", 1]) expect(parseConversation({ ...base, pausedUnknown: bad })).toEqual(base);
  });

  it("ticket 3.10: reads pausedBy: facilitator on a poll and a conversation, only with paused", () => {
    expect(pollResult({ status: 200, body: { id: "m", status: "pending", paused: true, pausedBy: "facilitator" } })).toEqual({ kind: "pending", paused: true, pausedBy: "facilitator" });
    expect(pollResult({ status: 200, body: { id: "m", status: "pending", pausedBy: "facilitator" } })).toEqual({ kind: "pending" });
    const base = { step: "clarify", messages: [] };
    expect(parseConversation({ ...base, paused: true, pausedBy: "facilitator" })).toEqual({ ...base, paused: true, pausedBy: "facilitator" });
    expect(parseConversation({ ...base, paused: true, pausedBy: "someone" })).toEqual({ ...base, paused: true });
  });

  it("reads GET /api/status: paused only as true, off on any other 200 body, and nothing to change on any other answer", () => {
    expect(statusResult({ status: 200, body: { paused: true } })).toEqual({ paused: true });
    for (const body of [{}, { paused: false }, { paused: "true" }, { pausedBy: "facilitator" }]) expect(statusResult({ status: 200, body })).toEqual({});
    // Ticket 3.10: a facilitator's Pause of this person.
    expect(statusResult({ status: 200, body: { paused: true, pausedBy: "facilitator" } })).toEqual({ paused: true, pausedBy: "facilitator" });
    expect(statusResult({ status: 200, body: { paused: true, pausedBy: "admin" } })).toEqual({ paused: true });
    for (const answer of [{ status: 200, body: null }, { status: 200, body: [true] }, { status: 401, body: {} }, { status: 500, body: { paused: true } }, { status: 0, body: null }]) {
      expect(statusResult(answer)).toBeUndefined();
    }
  });
});

describe("conversation (GET /api/conversation)", () => {
  it("reads the conversation and the message in flight", () => {
    const body = { step: "clarify", messages: [...asked, { id: "m2", author: "participant", text: "x", status: "pending" }], pendingId: "m2" };
    expect(conversationResult({ status: 200, body: { ...body, state: "open" } })).toEqual({ kind: "conversation", conversation: body });
    expect(parseConversation({ step: "clarify", state: "open", messages: [] })).toEqual({ step: "clarify", messages: [] });
  });

  it("ticket 3.40: WHEN the chat renders THEN no state or text says waiting for your facilitator", () => {
    // An older answer's `waiting` state is ignored (nothing waits for a facilitator); a flagged message stored before
    // ticket 3.39 is shown as it is, with no reply.
    const old = { step: "clarify", state: "waiting", messages: [...asked, { id: "m2", author: "participant", text: "x", status: "flagged" }] };
    expect(parseConversation(old)).toEqual({ step: "clarify", messages: old.messages });
    expect(parseConversation(old)).not.toHaveProperty("state");
    // Polling a flagged message stops (as a lost one: the page reads the conversation again).
    expect(pollResult({ status: 200, body: { id: "m2", status: "flagged", paused: true } })).toEqual({ kind: "lost" });
    expect(sendResult({ status: 409, body: { reason: "waiting", message: "m" } })).toEqual({ kind: "show", message: MESSAGES.failed, tone: "error" });
    // No stage, text or element of the chat speaks of a facilitator's decision.
    expect([stageOf(false, []), stageOf(true, asked), stageOf(false, asked)]).toEqual(["idle", "working", "reply"]);
    expect(Object.keys(CHAT_TEXTS)).not.toContain("waiting");
    const page = readFileSync(fileURLToPath(new URL("../index.html", import.meta.url)), "utf8");
    const code = readFileSync(fileURLToPath(new URL("./chat.ts", import.meta.url)), "utf8") + readFileSync(fileURLToPath(new URL("./main.ts", import.meta.url)), "utf8");
    for (const text of [page, code, JSON.stringify(CHAT_TEXTS), JSON.stringify(MESSAGES)]) {
      expect(text.toLowerCase()).not.toContain("waiting for your facilitator");
      expect(text).not.toContain("waiting-notice");
    }
  });

  it("keeps offersSpec only when true and drops unknown fields", () => {
    const body = { step: "clarify", state: "open", messages: [{ id: "a", author: "assistant", text: "t", offersSpec: true, extra: 1 }] };
    expect(parseConversation(body)?.messages).toEqual([{ id: "a", author: "assistant", text: "t", offersSpec: true }]);
  });

  it("refuses a malformed conversation, is signed out on 401 and reports failures", () => {
    for (const body of [null, {}, { step: 1, messages: [] }, { step: "clarify", messages: "none" }, { step: "clarify", state: "open", messages: [{ id: 1 }] }]) {
      expect(conversationResult({ status: 200, body }), JSON.stringify(body)).toEqual({ kind: "show", message: MESSAGES.failed, tone: "error" });
    }
    expect(conversationResult({ status: 401, body: null })).toEqual({ kind: "signed-out" });
    expect(conversationResult({ status: 0, body: null })).toEqual({ kind: "show", message: MESSAGES.offline, tone: "error" });
  });
});

describe("sending (POST /api/conversation/messages)", () => {
  it("gets the id on 202 and tells busy and no-nickname apart", () => {
    expect(sendResult({ status: 202, body: { id: "m9" } })).toEqual({ kind: "sent", id: "m9" });
    expect(sendResult({ status: 202, body: {} })).toMatchObject({ kind: "show" });
    for (const reason of ["busy", "no-nickname"] as const) expect(sendResult({ status: 409, body: { reason, message: "m" } })).toEqual({ kind: reason });
    expect(sendResult({ status: 400, body: { message: "Send a JSON body with a text of 1 to 2000 characters." } })).toMatchObject({
      message: "Send a JSON body with a text of 1 to 2000 characters.",
    });
    expect(sendResult({ status: 401, body: null })).toEqual({ kind: "signed-out" });
    expect(sendResult({ status: 429, body: null })).toEqual({ kind: "show", message: MESSAGES.retry, tone: "info" });
  });
});

describe("polling (GET /api/conversation/messages/{id})", () => {
  it("polls every 2 seconds", () => {
    expect(POLL_INTERVAL_MS).toBe(2000);
  });

  it("keeps polling while pending or on a passing failure, and stops on a reply, a 404 or a 401", () => {
    expect(pollResult({ status: 200, body: { id: "m", status: "pending" } })).toEqual({ kind: "pending" });
    for (const status of ["done", "declined", "failed"]) {
      expect(pollResult({ status: 200, body: { id: "m", status, reply: "r" } })).toEqual({ kind: "answered", status, reply: "r" });
    }
    expect(pollResult({ status: 200, body: { id: "m", status: "done" } })).toEqual({ kind: "retry" });
    for (const status of [0, 429, 500, 503]) expect(pollResult({ status, body: null })).toEqual({ kind: "retry" });
    expect(pollResult({ status: 404, body: null })).toEqual({ kind: "lost" });
    expect(pollResult({ status: 401, body: null })).toEqual({ kind: "signed-out" });
  });
});

describe("Write my spec", () => {
  it("appears after the first answered message and is highlighted once the AI offered", () => {
    expect(canWriteSpec([])).toBe(false);
    expect(canWriteSpec([{ id: "m", author: "participant", text: "x", status: "declined" }])).toBe(false);
    expect(canWriteSpec(asked)).toBe(true);
    expect(specOffered(asked)).toBe(false);
    const offered = [...asked, { id: "m2", author: "participant" as const, text: "me", status: "done" }, { id: "m2-r", author: "assistant" as const, text: "ok", offersSpec: true }];
    expect(specOffered(offered)).toBe(true);
    expect(specOffered([...offered, { id: "m3", author: "participant", text: "one more thing", status: "pending" }])).toBe(false);
  });

  it("moves on 200 and shows the API's reason on 409", () => {
    expect(writeSpecResult({ status: 200, body: { step: "spec" } })).toEqual({ kind: "moved" });
    expect(writeSpecResult({ status: 409, body: { reason: "busy", message: "Please wait for the answer to your last message." } })).toEqual({
      kind: "show",
      message: "Please wait for the answer to your last message.",
      tone: "error",
    });
    expect(writeSpecResult({ status: 401, body: null })).toEqual({ kind: "signed-out" });
    expect(writeSpecResult({ status: 500, body: null })).toEqual({ kind: "show", message: MESSAGES.failed, tone: "error" });
  });
});

describe("behind the scenes", () => {
  it("highlights the AI's work while waiting and the reply once there", () => {
    expect(stageOf(false, [])).toBe("idle");
    expect(stageOf(true, asked)).toBe("working");
    expect(stageOf(false, asked)).toBe("reply");
  });
});
