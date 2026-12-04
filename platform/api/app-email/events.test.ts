import { describe, expect, it } from "vitest";
import { FakeAppCostStore } from "../app-cost/fakes.js";
import { CostGate } from "../app-cost/meter.js";
import { FakeAppTokenStore } from "../app-token/fakes.js";
import { hashAppToken } from "../app-token/token.js";
import { APP_EMAIL_ROUTE, EMAIL_TEXTS, handleEmailRequest } from "./email.js";
import { BOUNCES_TO_STOP, BOUNCES_TO_STOP_IN_TOTAL, handleEmailEvent, readEmailEvent, type EmailEventLogEntry, type SesEventBridgeEvent } from "./events.js";
import { FakeAppEmailTable, FakeMailer } from "./fakes.js";

const NOW = new Date("2026-12-04T10:00:00.000Z");
// SES's mailbox simulator: these addresses bounce (permanently) and report spam.
const BOUNCE = "bounce@simulator.amazonses.com";
const COMPLAINT = "complaint@simulator.amazonses.com";
const SOFT = "ooto@simulator.amazonses.com";

/** An EventBridge event of SES, as the `ssd-workshop-email` configuration set sends it (addresses included). */
function sesEvent(kind: "Bounce" | "Complaint", to: string, app: string | null = "ada-42", extra: { bounceType?: string; configurationSet?: string } = {}): SesEventBridgeEvent {
  const tags: Record<string, string[]> = { "ses:configuration-set": [extra.configurationSet ?? "ssd-workshop-email"], "ses:from-domain": ["rankly.games"], "ses:caller-identity": ["ssd-workshop-api-app-email"] };
  if (app !== null) tags["ssd-workshop-app"] = [app];
  const mail = { timestamp: NOW.toISOString(), source: "ssd-workshop@rankly.games", messageId: "0100018f", destination: [to], commonHeaders: { from: ['"ada-42 (SSD Workshop app)" <ssd-workshop@rankly.games>'], to: [to], subject: "Team lunch" }, tags };
  const detail =
    kind === "Bounce"
      ? { eventType: "Bounce", bounce: { bounceType: extra.bounceType ?? "Permanent", bounceSubType: "General", bouncedRecipients: [{ emailAddress: to, action: "failed", status: "5.1.1", diagnosticCode: `smtp; 550 5.1.1 <${to}>: user unknown` }], timestamp: NOW.toISOString() }, mail }
      : { eventType: "Complaint", complaint: { complainedRecipients: [{ emailAddress: to }], complaintFeedbackType: "abuse", timestamp: NOW.toISOString() }, mail };
  return { source: "aws.ses", "detail-type": kind === "Bounce" ? "Email Bounced" : "Email Complaint Received", detail };
}

function setup() {
  const table = new FakeAppEmailTable();
  const logs: EmailEventLogEntry[] = [];
  const deps = { store: table, now: () => NOW, log: (e: EmailEventLogEntry) => logs.push(e) };
  return { table, logs, deps, handle: (event: SesEventBridgeEvent) => handleEmailEvent(event, deps) };
}

describe("app emails (ticket 3.34): bounces and spam reports", () => {
  it("reads the app and the kind from the tag; ignores events of other sets, without the app's tag, or soft bounces", () => {
    expect(readEmailEvent(sesEvent("Bounce", BOUNCE))).toEqual({ ok: true, app: "ada-42", kind: "bounce" });
    expect(readEmailEvent(sesEvent("Complaint", COMPLAINT, "Ada-42"))).toEqual({ ok: true, app: "ada-42", kind: "complaint" });
    expect(readEmailEvent(sesEvent("Bounce", SOFT, "ada-42", { bounceType: "Transient" }))).toEqual({ ok: false, reason: "soft" });
    expect(readEmailEvent(sesEvent("Bounce", BOUNCE, null))).toEqual({ ok: false, reason: "other" });
    expect(readEmailEvent(sesEvent("Bounce", BOUNCE, "ada-42", { configurationSet: "rankly-dev" }))).toEqual({ ok: false, reason: "other" });
    expect(readEmailEvent(sesEvent("Bounce", BOUNCE, "x/../y"))).toEqual({ ok: false, reason: "other" });
    expect(readEmailEvent({ source: "aws.ecs", detail: {} })).toEqual({ ok: false, reason: "other" });
  });

  it(`WHEN ${BOUNCES_TO_STOP} emails of an app bounce (bounce@simulator.amazonses.com) in a day THEN its sending stops; ${BOUNCES_TO_STOP - 1} do not`, async () => {
    const { table, handle, logs } = setup();
    await handle(sesEvent("Bounce", BOUNCE));
    await handle(sesEvent("Bounce", BOUNCE));
    expect(table.stops.size).toBe(0);
    await handle(sesEvent("Bounce", BOUNCE));
    expect(table.stops.get("ada-42")).toEqual({ kind: "bounces", since: NOW.toISOString() });
    expect(logs.map((l) => [l.outcome, l.count, l.total])).toEqual([
      ["counted", 1, 1],
      ["counted", 2, 2],
      ["stopped", 3, 3],
    ]);
  });

  it(`ticket 3.34 try 2: WHEN an app's emails bounce ${BOUNCES_TO_STOP_IN_TOTAL} times in total since the last turn-on, never ${BOUNCES_TO_STOP} in one day, THEN its sending stops; turning it on starts the total again`, async () => {
    const table = new FakeAppEmailTable();
    const logs: EmailEventLogEntry[] = [];
    let now = new Date("2026-12-01T10:00:00.000Z");
    const handle = (event: SesEventBridgeEvent) => handleEmailEvent(event, { store: table, now: () => now, log: (e) => logs.push(e) });
    const nextDay = () => {
      now = new Date(now.getTime() + 24 * 3600 * 1000);
    };
    // Two a day, just under the daily threshold: day 1 (2), day 2 (4), day 3's first is the 5th in total.
    for (let i = 0; i < 2; i += 1) await handle(sesEvent("Bounce", BOUNCE));
    nextDay();
    for (let i = 0; i < 2; i += 1) await handle(sesEvent("Bounce", BOUNCE));
    expect(table.stops.size).toBe(0);
    nextDay();
    await handle(sesEvent("Bounce", BOUNCE));
    expect(table.stops.get("ada-42")).toEqual({ kind: "bounces", since: now.toISOString() });
    expect(logs.at(-1)).toMatchObject({ outcome: "stopped", kind: "bounce", count: 1, total: BOUNCES_TO_STOP_IN_TOTAL });
    // Complaints never add to the bounce total.
    expect(table.bounceTotals.get("ada-42")).toBe(BOUNCES_TO_STOP_IN_TOTAL);
    // Turned back on: the total starts again, so the next day's single bounce does not stop it.
    expect(await table.turnEmailOn("ada-42")).toBe(true);
    expect(table.bounceTotals.has("ada-42")).toBe(false);
    nextDay();
    await handle(sesEvent("Bounce", BOUNCE));
    expect(table.stops.size).toBe(0);
    expect(logs.at(-1)).toMatchObject({ outcome: "counted", count: 1, total: 1 });
  });

  it("WHEN one email of an app is reported as spam (complaint@simulator.amazonses.com) THEN its sending stops at once; other apps are not touched", async () => {
    const { table, handle } = setup();
    await handle(sesEvent("Complaint", COMPLAINT));
    expect([...table.stops.entries()]).toEqual([["ada-42", { kind: "complaints", since: NOW.toISOString() }]]);
  });

  it("WHEN soft bounces or other events arrive THEN nothing is counted", async () => {
    const { table, handle, logs } = setup();
    for (let i = 0; i < 5; i += 1) await handle(sesEvent("Bounce", SOFT, "ada-42", { bounceType: "Transient" }));
    await handle(sesEvent("Bounce", BOUNCE, null));
    expect(table.days.size).toBe(0);
    expect(table.stops.size).toBe(0);
    expect(logs.map((l) => l.outcome)).toEqual(["soft-bounce", "soft-bounce", "soft-bounce", "soft-bounce", "soft-bounce", "ignored"]);
  });

  it("WHEN the app's emails bounce above the threshold THEN the route refuses its emails (409) and sends nothing, until a facilitator turns sending back on", async () => {
    const { table, handle } = setup();
    const mailer = new FakeMailer();
    const tokens = new FakeAppTokenStore();
    const key = "S".repeat(43);
    tokens.serverKeys.set("ada-42", hashAppToken(key));
    table.domains = ["simulator.amazonses.com"];
    const deps = { tokens, store: table, mailer, gate: new CostGate(new FakeAppCostStore(), () => NOW, async () => undefined), switchedOn: () => Promise.resolve(true), now: () => NOW, sleep: async () => undefined, log: () => undefined };
    const send = () =>
      handleEmailRequest(
        { routeKey: APP_EMAIL_ROUTE, pathParameters: { nickname: "ada-42" }, headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify({ to: BOUNCE, subject: "Hi", text: "Hello" }) },
        deps,
      );
    for (let i = 0; i < BOUNCES_TO_STOP; i += 1) {
      expect((await send()).statusCode).toBe(202);
      await handle(sesEvent("Bounce", BOUNCE));
    }
    const refused = await send();
    expect(refused.statusCode).toBe(409);
    expect(JSON.parse(refused.body ?? "")).toEqual({ message: EMAIL_TEXTS.stopped });
    expect(mailer.sent).toHaveLength(BOUNCES_TO_STOP);
    expect(await table.turnEmailOn("ada-42")).toBe(true);
    expect((await send()).statusCode).toBe(202);
    expect(mailer.sent).toHaveLength(BOUNCES_TO_STOP + 1);
  });

  it("WHEN the table fails THEN the handler throws (EventBridge tries again) with no address in the error", async () => {
    const { table, handle } = setup();
    table.failure = Object.assign(new Error("boom"), { name: "InternalServerError" });
    await expect(handle(sesEvent("Bounce", BOUNCE))).rejects.toThrow("boom");
  });

  it("WHEN bounce and complaint events are handled THEN no log line holds an address or the subject", async () => {
    const { handle, logs } = setup();
    for (const event of [sesEvent("Bounce", BOUNCE), sesEvent("Complaint", COMPLAINT), sesEvent("Bounce", SOFT, "ada-42", { bounceType: "Transient" }), sesEvent("Bounce", BOUNCE, null)]) await handle(event);
    const text = JSON.stringify(logs);
    expect(logs).toHaveLength(4);
    expect(text).not.toContain("@");
    expect(text).not.toContain("simulator");
    expect(text).not.toContain("Team lunch");
  });
});
