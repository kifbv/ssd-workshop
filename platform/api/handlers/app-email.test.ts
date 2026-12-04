import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeAppCostStore } from "../app-cost/fakes.js";
import { CostGate } from "../app-cost/meter.js";
import { APP_EMAIL_ROUTE } from "../app-email/email.js";
import { FakeAppEmailTable, FakeMailer } from "../app-email/fakes.js";
import { FakeAppTokenStore } from "../app-token/fakes.js";
import { hashAppToken } from "../app-token/token.js";
import { createHandler as createEventHandler, logEntry as eventLogEntry } from "./app-email-events.js";
import { createHandler, logEntry } from "./app-email.js";

afterEach(() => vi.restoreAllMocks());

const ADDRESSES = ["colleague@partner.example", "bounce@simulator.amazonses.com", "stranger@elsewhere.example"];

describe("ticket 3.34: the email functions' logs", () => {
  it("WHEN an email is sent and its bounce is handled THEN nothing either function writes to its log holds an address", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
    const table = new FakeAppEmailTable();
    table.allowList.add(ADDRESSES[0] ?? "");
    table.domains = ["simulator.amazonses.com"];
    const tokens = new FakeAppTokenStore();
    tokens.serverKeys.set("ada-42", hashAppToken("S".repeat(43)));
    const mailer = new FakeMailer();
    const now = () => new Date("2026-12-04T10:00:00.000Z");
    const send = createHandler({ tokens, store: table, mailer, gate: new CostGate(new FakeAppCostStore(), now, async () => undefined), switchedOn: async () => true, now, sleep: async () => undefined, log: logEntry });
    const answer = await send({
      routeKey: APP_EMAIL_ROUTE,
      pathParameters: { nickname: "ada-42" },
      headers: { "content-type": "application/json", authorization: `Bearer ${"S".repeat(43)}` },
      body: JSON.stringify({ to: ADDRESSES, subject: "Hi", text: "Hello" }),
    });
    expect(answer.statusCode).toBe(202);
    expect(mailer.sent).toHaveLength(2);
    const handle = createEventHandler({ store: table, now, log: eventLogEntry });
    const mail = { destination: [ADDRESSES[1]], commonHeaders: { to: [ADDRESSES[1]] }, tags: { "ses:configuration-set": ["ssd-workshop-email"], "ssd-workshop-app": ["ada-42"] } };
    await handle({ source: "aws.ses", detail: { eventType: "Bounce", bounce: { bounceType: "Permanent", bouncedRecipients: [{ emailAddress: ADDRESSES[1] }] }, mail } });
    table.failure = Object.assign(new Error(`failed for ${ADDRESSES[1]}`), { name: "InternalServerError" });
    await expect(handle({ source: "aws.ses", detail: { eventType: "Complaint", complaint: { complainedRecipients: [{ emailAddress: ADDRESSES[1] }] }, mail } })).rejects.toThrow("app email event failed: InternalServerError");
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(line).not.toContain("@");
  });
});
