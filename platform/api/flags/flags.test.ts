import { describe, expect, it } from "vitest";
import { declineReply, DEFAULT_SUGGESTION, suggestionPhrase } from "./flags.js";

// Restored from the guardrail tests (ticket 3.39 moved the decline sentence here for a facilitator's rejection).

/** One sentence: no sentence break inside, one end mark at the end. */
const isOneSentence = (text: string): boolean => /^[A-Z][^.!?]*(?:[.!?])$/.test(text) && !/[.!?]\s/.test(text);

describe("declineReply (criterion 2)", () => {
  it("is exactly one polite sentence that ends with the in-scope suggestion", () => {
    const reply = declineReply("A habit tracker for your weekly runs");
    expect(reply).toBe("Sorry, that's outside what we can build in this workshop, but how about a habit tracker for your weekly runs instead?");
    expect(isOneSentence(reply)).toBe(true);
  });

  it("stays one sentence whatever the model suggests", () => {
    for (const suggestion of [
      "A recipe list. It could also show a shopping list! Great?",
      'a "quiz": with scores; and timers',
      "x".repeat(300),
      "word ".repeat(60),
      "",
      "...",
      "e.g. a tracker",
    ]) {
      const reply = declineReply(suggestion);
      expect(isOneSentence(reply), reply).toBe(true);
      expect(reply.length, reply).toBeLessThan(200);
    }
  });

  it("falls back to a default suggestion", () => {
    expect(suggestionPhrase(undefined)).toBe(DEFAULT_SUGGESTION);
    expect(suggestionPhrase("  ?! ")).toBe(DEFAULT_SUGGESTION);
    expect(declineReply(undefined)).toContain(DEFAULT_SUGGESTION);
  });
});

