// Ticket 3.31: the Secrets card's rules, and the 422 a key-like message or edited spec gets.
import { describe, expect, it } from "vitest";
import { SECRET_TEXTS } from "../../api/workshop/texts.js";
import { sendResult } from "./chat.js";
import { MESSAGES } from "./flow.js";
import { editResult } from "./live-view.js";
import { hasSecretsSection, secretChangeResult, secretPath, secretRowView, secretsKey, secretsResult, SECRETS_CARD_TEXTS } from "./secrets-view.js";

const SET = "2026-12-03T10:00:00.000Z";

describe("the Secrets card (ticket 3.31)", () => {
  it("shows the card only for a spec with a ## Secrets heading", () => {
    expect(hasSecretsSection("# A\n\n## What it does\nx\n\n## Secrets\n- WEATHER_KEY: the key")).toBe(true);
    expect(hasSecretsSection("# A\n\n## secrets  \n- X")).toBe(true);
    expect(hasSecretsSection("# A\n\n## What it does\nNo secrets here.\n### Secrets")).toBe(false);
  });

  it("reads the list: names that pass the pattern, once each, a date or null, and nothing else", () => {
    const answer = {
      status: 200,
      body: {
        secrets: [
          { name: "WEATHER_KEY", purpose: "the key", inSpec: true, setAt: SET },
          { name: "MAP_TOKEN", purpose: "", inSpec: true, setAt: null },
          { name: "OLD_KEY", purpose: "", inSpec: false, setAt: SET },
          { name: "WEATHER_KEY", purpose: "again", inSpec: true, setAt: null },
          { name: "bad name", purpose: "x", inSpec: true, setAt: null },
          { name: "SOME_KEY", purpose: 3, setAt: "not a date", value: "never read" },
          "junk",
        ],
      },
    };
    expect(secretsResult(answer)).toEqual({
      kind: "list",
      secrets: [
        { name: "WEATHER_KEY", purpose: "the key", inSpec: true, setAt: SET },
        { name: "MAP_TOKEN", purpose: "", inSpec: true, setAt: null },
        { name: "OLD_KEY", purpose: "", inSpec: false, setAt: SET },
        { name: "SOME_KEY", purpose: "", inSpec: true, setAt: null },
      ],
    });
    expect(secretsResult({ status: 200, body: {} })).toMatchObject({ kind: "show" });
    expect(secretsResult({ status: 401, body: null })).toEqual({ kind: "signed-out" });
    expect(secretsResult({ status: 0, body: null })).toEqual({ kind: "show", message: MESSAGES.offline, tone: "error" });
  });

  it("reads a save or a removal: the new date, or the API's words for a refusal", () => {
    expect(secretChangeResult({ status: 200, body: { name: "WEATHER_KEY", setAt: SET } })).toEqual({ kind: "done", setAt: SET });
    expect(secretChangeResult({ status: 200, body: { name: "WEATHER_KEY", setAt: null } })).toEqual({ kind: "done", setAt: null });
    expect(secretChangeResult({ status: 200, body: {} })).toMatchObject({ kind: "show" });
    for (const status of [400, 404, 409, 413, 415]) {
      expect(secretChangeResult({ status, body: { message: SECRET_TEXTS.notInSpec } })).toEqual({ kind: "refused", message: SECRET_TEXTS.notInSpec });
    }
    expect(secretChangeResult({ status: 401, body: null })).toEqual({ kind: "signed-out" });
    expect(secretChangeResult({ status: 500, body: null })).toMatchObject({ kind: "show", message: MESSAGES.failed });
  });

  it("shows a field until set, then Set on <date> with Replace and Remove; a name the spec dropped can only be removed", () => {
    const row = { name: "WEATHER_KEY", purpose: "p", inSpec: true, setAt: null };
    expect(secretRowView(row, false)).toEqual({ status: SECRETS_CARD_TEXTS.notSet, showField: true, showReplace: false, showCancel: false });
    expect(secretRowView({ ...row, setAt: SET }, false)).toEqual({ status: "Set on 3 Dec", showField: false, showReplace: true, showCancel: false });
    expect(secretRowView({ ...row, setAt: SET }, true)).toEqual({ status: "Set on 3 Dec", showField: true, showReplace: false, showCancel: true });
    expect(secretRowView({ ...row, inSpec: false, setAt: SET }, false)).toEqual({
      status: "Set on 3 Dec",
      showField: false,
      showReplace: false,
      showCancel: false,
      note: SECRETS_CARD_TEXTS.notInSpec,
    });
  });

  it("names the path and keys the list by what it shows", () => {
    expect(secretPath("WEATHER_KEY")).toBe("/api/secrets/WEATHER_KEY");
    const row = { name: "A", purpose: "", inSpec: true, setAt: null };
    expect(secretsKey([row])).toBe(secretsKey([{ ...row }]));
    expect(secretsKey([row])).not.toBe(secretsKey([{ ...row, setAt: SET }]));
  });
});

describe("a key typed in a message or the editor (ticket 3.31, criterion 4)", () => {
  const refusal = { status: 422, body: { message: SECRET_TEXTS.refusedInChat, reason: "secret-value" } };

  it("says why a message was refused", () => {
    expect(sendResult(refusal)).toEqual({ kind: "secret-value", message: SECRET_TEXTS.refusedInChat });
    expect(sendResult({ status: 422, body: {} })).toMatchObject({ kind: "show", message: MESSAGES.failed });
  });

  it("keeps the editor open with the reason", () => {
    expect(editResult(refusal)).toEqual({ kind: "invalid", message: SECRET_TEXTS.refusedInChat });
  });
});
