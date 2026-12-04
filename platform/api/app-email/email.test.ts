import { describe, expect, it } from "vitest";
import { FakeAppCostStore } from "../app-cost/fakes.js";
import { CostGate, emailCost } from "../app-cost/meter.js";
import { FakeAppTokenStore } from "../app-token/fakes.js";
import { EDIT_KIND, hashAppToken } from "../app-token/token.js";
import type { HttpRequest } from "../http.js";
import {
  ANSWER_AFTER_MS,
  APP_EMAIL_ROUTE,
  composeEmail,
  EMAIL_TEXTS,
  EMAILS_PER_APP_PER_DAY,
  footerLine,
  handleEmailRequest,
  MAX_RECIPIENTS,
  MAX_SUBJECT_CHARS,
  MAX_TEXT_CHARS,
  parseEmailRequest,
  subjectPrefix,
  type EmailLogEntry,
} from "./email.js";
import { FakeAppEmailTable, FakeMailer } from "./fakes.js";

const SERVER_KEY = "S".repeat(43);
const OTHER_KEY = "O".repeat(43);
const EDIT_SECRET = "E".repeat(43);
const NOW = new Date("2026-12-04T10:00:00.000Z");
// Stand-in addresses: a colleague on the allow-list, one at the company's domain, two strangers.
const LISTED = "colleague@partner.example";
const COMPANY = "someone@company.example";
const STRANGER = "stranger@elsewhere.example";
const STRANGER2 = "other@elsewhere.example";

function setup() {
  const table = new FakeAppEmailTable();
  table.allowList.add(LISTED);
  table.domains = ["company.example"];
  const mailer = new FakeMailer();
  const tokens = new FakeAppTokenStore();
  tokens.serverKeys.set("ada-42", hashAppToken(SERVER_KEY));
  tokens.serverKeys.set("bob-99", hashAppToken(OTHER_KEY));
  tokens.tokens.set(hashAppToken(EDIT_SECRET), { app: "ada-42", nickname: "Ada-42", kind: EDIT_KIND });
  const costs = new FakeAppCostStore();
  const gate = new CostGate(costs, () => NOW, async () => undefined);
  const logs: EmailLogEntry[] = [];
  const sleeps: number[] = [];
  let on = true;
  const deps = {
    tokens,
    store: table,
    mailer,
    gate,
    switchedOn: () => Promise.resolve(on),
    now: () => NOW,
    sleep: (ms: number) => {
      sleeps.push(ms);
      // The deadline comes after every fake call has settled (they resolve in microtasks), unless a test holds one.
      return new Promise<void>((resolve) => setImmediate(resolve));
    },
    log: (entry: EmailLogEntry) => logs.push(entry),
  };
  const send = (body: unknown, extra: Partial<HttpRequest> = {}) => handleEmailRequest(request(body, extra), deps);
  return { send, table, mailer, costs, logs, sleeps, deps, switchOff: () => (on = false) };
}

function request(body: unknown, extra: Partial<HttpRequest> = {}): HttpRequest {
  return {
    routeKey: APP_EMAIL_ROUTE,
    pathParameters: { nickname: "Ada-42" },
    headers: { "content-type": "application/json", authorization: `Bearer ${SERVER_KEY}` },
    body: JSON.stringify(body),
    ...extra,
  };
}
const json = (body: string | undefined): unknown => JSON.parse(body ?? "");
const mail = (to: unknown) => ({ to, subject: "Team lunch", text: "Lunch is at noon.\nSee you there." });

describe("app emails (ticket 3.34): the route", () => {
  it("WHEN the app's server code sends an email THEN each allowed recipient gets their own plain-text copy from the workshop's sender, with the app's line and tag", async () => {
    const { send, mailer, logs, sleeps, costs } = setup();
    const res = await send(mail([LISTED, COMPANY]));
    expect(res.statusCode).toBe(202);
    expect(json(res.body)).toEqual({ message: EMAIL_TEXTS.accepted });
    expect(mailer.sent).toEqual([
      { app: "ada-42", from: '"ada-42 (SSD Workshop app)" <ssd-workshop@rankly.games>', to: LISTED, subject: "[ada-42 app] Team lunch", text: `Lunch is at noon.\nSee you there.\n\n-- \n${footerLine("ada-42")}\n` },
      { app: "ada-42", from: '"ada-42 (SSD Workshop app)" <ssd-workshop@rankly.games>', to: COMPANY, subject: "[ada-42 app] Team lunch", text: `Lunch is at noon.\nSee you there.\n\n-- \n${footerLine("ada-42")}\n` },
    ]);
    expect(footerLine("Ada-42")).toBe("Sent by the workshop app ada-42 at workshop.rankly.games");
    expect(sleeps).toEqual([ANSWER_AFTER_MS]);
    expect(costs.figure("ada-42", "2026-12-04")).toBe(emailCost(2));
    expect(logs).toEqual([{ event: "app-email", outcome: "accepted", status: 202, durationMs: 0, recipients: 2, sent: 2, failed: 0, costUsd: emailCost(2) }]);
  });

  it("accepts one address as a text, and the same address twice counts once", async () => {
    const { send, mailer } = setup();
    expect((await send(mail(LISTED))).statusCode).toBe(202);
    expect((await send(mail([LISTED, ` ${LISTED.toUpperCase()} `]))).statusCode).toBe(202);
    expect(mailer.sent.map((m) => m.to)).toEqual([LISTED, LISTED]);
  });

  it(`WHEN an app sends more than ${EMAILS_PER_APP_PER_DAY} emails in a UTC day THEN the route refuses (429) and sends nothing more`, async () => {
    const { send, mailer, table, logs } = setup();
    for (let i = 0; i < EMAILS_PER_APP_PER_DAY; i += 1) expect((await send(mail(LISTED))).statusCode).toBe(202);
    const res = await send(mail(LISTED));
    expect(res.statusCode).toBe(429);
    expect(json(res.body)).toEqual({ message: EMAIL_TEXTS.daily });
    expect(mailer.sent).toHaveLength(EMAILS_PER_APP_PER_DAY);
    expect(table.days.get("ada-42 2026-12-04")?.sent).toBe(EMAILS_PER_APP_PER_DAY);
    expect(logs.at(-1)).toMatchObject({ outcome: "daily-limit", status: 429 });
  });

  it("WHEN 60 emails are sent at once (a burst) THEN exactly 50 go out and 10 are refused (one atomic count)", async () => {
    const { send, mailer } = setup();
    const answers = await Promise.all(Array.from({ length: 60 }, () => send(mail(COMPANY))));
    expect(answers.filter((a) => a.statusCode === 202)).toHaveLength(EMAILS_PER_APP_PER_DAY);
    expect(answers.filter((a) => a.statusCode === 429)).toHaveLength(10);
    expect(mailer.sent).toHaveLength(EMAILS_PER_APP_PER_DAY);
  });

  it(`WHEN an email has more than ${MAX_RECIPIENTS} recipients THEN the route refuses (400), sends nothing, counts nothing and charges nothing`, async () => {
    const { send, mailer, table, costs } = setup();
    const eleven = Array.from({ length: MAX_RECIPIENTS + 1 }, (_, i) => `person${i}@company.example`);
    const res = await send(mail(eleven));
    expect(res.statusCode).toBe(400);
    expect(json(res.body)).toEqual({ message: EMAIL_TEXTS.tooMany });
    expect(mailer.sent).toEqual([]);
    expect(table.days.size).toBe(0);
    expect(costs.apps.size).toBe(0);
    // Ten is allowed.
    expect((await send(mail(eleven.slice(0, MAX_RECIPIENTS)))).statusCode).toBe(202);
    expect(mailer.sent).toHaveLength(MAX_RECIPIENTS);
  });

  it("WHEN some recipients are neither listed nor at the company's domain THEN they are left out silently: the answer is the same whoever is kept", async () => {
    const answers: unknown[] = [];
    const sleeps: number[][] = [];
    const sentTo: string[][] = [];
    for (const to of [[LISTED], [STRANGER], [LISTED, STRANGER], [STRANGER, STRANGER2], [COMPANY]]) {
      const { send, mailer, sleeps: s } = setup();
      const res = await send(mail(to));
      answers.push({ status: res.statusCode, headers: res.headers, body: res.body });
      sleeps.push(s);
      sentTo.push(mailer.sent.map((m) => m.to));
    }
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(sleeps).toEqual(Array.from({ length: 5 }, () => [ANSWER_AFTER_MS]));
    expect(sentTo).toEqual([[LISTED], [], [LISTED], [], [COMPANY]]);
  });

  it("WHEN every recipient is left out THEN the email still counts towards the day's 50 (a probing loop stops too)", async () => {
    const { send, table, mailer } = setup();
    for (let i = 0; i < EMAILS_PER_APP_PER_DAY; i += 1) await send(mail(STRANGER));
    expect(table.days.get("ada-42 2026-12-04")?.sent).toBe(EMAILS_PER_APP_PER_DAY);
    expect((await send(mail(LISTED))).statusCode).toBe(429);
    expect(mailer.sent).toEqual([]);
  });

  it("WHEN SES refuses a copy or the table fails in the recipients' part THEN the answer is still the neutral 202 (failures say nothing about who was kept)", async () => {
    const { send, mailer, table, logs } = setup();
    mailer.failFor.add(LISTED);
    const failedSend = await send(mail([LISTED, STRANGER]));
    expect(failedSend.statusCode).toBe(202);
    expect(json(failedSend.body)).toEqual({ message: EMAIL_TEXTS.accepted });
    expect(logs.at(-1)).toMatchObject({ outcome: "accepted", sent: 0, failed: 1, error: "MessageRejected" });
    const lookup = table.isAllowListed.bind(table);
    table.isAllowListed = () => Promise.reject(Object.assign(new Error("boom"), { name: "ProvisionedThroughputExceededException" }));
    const failedRead = await send(mail([LISTED]));
    expect(failedRead.statusCode).toBe(202);
    expect(json(failedRead.body)).toEqual({ message: EMAIL_TEXTS.accepted });
    table.isAllowListed = lookup;
  });

  it("WHEN the recipients' part is still running at the deadline (a slow lookup) THEN the neutral 202 goes out at the deadline anyway", async () => {
    const { send, table, logs, sleeps } = setup();
    // A lookup that never answers: only the deadline can end the request.
    table.isAllowListed = () => new Promise<boolean>(() => undefined);
    const res = await send(mail([LISTED]));
    expect(res.statusCode).toBe(202);
    expect(json(res.body)).toEqual({ message: EMAIL_TEXTS.accepted });
    expect(sleeps).toEqual([ANSWER_AFTER_MS]);
    expect(logs.at(-1)).toMatchObject({ outcome: "accepted", late: true });
    expect(logs.at(-1)).not.toHaveProperty("sent");
  });

  it("WHEN the caller holds the edit link, another app's server key, a wrong key or none THEN 401 and nothing is read, counted or sent: email is server-code-only", async () => {
    const { send, mailer, table } = setup();
    for (const authorization of [`Bearer ${EDIT_SECRET}`, `Bearer ${OTHER_KEY}`, `Bearer ${"x".repeat(43)}`, undefined]) {
      const res = await send(mail(LISTED), { headers: { "content-type": "application/json", ...(authorization === undefined ? {} : { authorization }) } });
      expect(res.statusCode).toBe(401);
      expect(json(res.body)).toEqual({ message: EMAIL_TEXTS.serverKeyOnly });
    }
    // Another app's key on its own route works, for that app only.
    expect((await send(mail(LISTED), { pathParameters: { nickname: "bob-99" }, headers: { "content-type": "application/json", authorization: `Bearer ${OTHER_KEY}` } })).statusCode).toBe(202);
    expect(mailer.sent.map((m) => m.app)).toEqual(["bob-99"]);
    expect([...table.days.keys()]).toEqual(["bob-99 2026-12-04"]);
  });

  it("refuses HTML, attachments, cc, bcc, from, reply-to, a bad subject or text, and anything not JSON (400/415), sending nothing", async () => {
    const { send, mailer } = setup();
    for (const extra of [{ html: "<b>x</b>" }, { attachments: [] }, { cc: LISTED }, { bcc: LISTED }, { from: LISTED }, { replyTo: LISTED }]) {
      const res = await send({ ...mail(LISTED), ...extra });
      expect(res.statusCode).toBe(400);
      expect(json(res.body)).toEqual({ message: EMAIL_TEXTS.fields });
    }
    for (const body of [
      { ...mail(LISTED), subject: "" },
      { ...mail(LISTED), subject: "Two\nlines" },
      { ...mail(LISTED), subject: "x".repeat(201) },
      { ...mail(LISTED), text: "" },
      { ...mail(LISTED), text: "x".repeat(MAX_TEXT_CHARS + 1) },
      { ...mail(LISTED), text: "bell\u0007" },
      mail([]),
      mail(["not an address"]),
      mail([42]),
    ]) {
      expect((await send(body)).statusCode).toBe(400);
    }
    expect((await send(mail(LISTED), { headers: { "content-type": "text/plain", authorization: `Bearer ${SERVER_KEY}` } })).statusCode).toBe(415);
    expect((await send(mail(LISTED), { body: "[1]" })).statusCode).toBe(400);
    expect(mailer.sent).toEqual([]);
  });

  it("WHEN server code is switched off (or the workshop stopped) THEN 503; WHEN the app's sending is stopped THEN 409; nothing is counted or sent", async () => {
    const stopped = setup();
    stopped.table.stops.set("ada-42", { kind: "bounces", since: NOW.toISOString() });
    const res = await stopped.send(mail(LISTED));
    expect(res.statusCode).toBe(409);
    expect(json(res.body)).toEqual({ message: EMAIL_TEXTS.stopped });
    const off = setup();
    off.switchOff();
    expect((await off.send(mail(LISTED))).statusCode).toBe(503);
    for (const s of [stopped, off]) {
      expect(s.mailer.sent).toEqual([]);
      expect(s.table.days.size).toBe(0);
    }
  });

  it("WHEN the app (or all apps) reached its running-cost cap THEN 429 with the cap's text and nothing is sent (ticket 3.33's gate, reserved before sending)", async () => {
    const { send, costs, mailer } = setup();
    costs.apps.set("ada-42 2026-12-04", 1);
    const res = await send(mail(LISTED));
    expect(res.statusCode).toBe(429);
    expect(json(res.body)).toEqual({ message: EMAIL_TEXTS.limit });
    costs.apps.clear();
    costs.totals.set("2026-12-04", 15);
    expect(json((await send(mail(LISTED))).body)).toEqual({ message: EMAIL_TEXTS.workshopLimit });
    expect(mailer.sent).toEqual([]);
  });

  it("answers 404 for a malformed name or another route", async () => {
    const { send } = setup();
    expect((await send(mail(LISTED), { pathParameters: { nickname: "a" } })).statusCode).toBe(404);
    expect((await send(mail(LISTED), { routeKey: "GET /api/apps/{nickname}/email" })).statusCode).toBe(404);
  });

  it("WHEN an email is sent (or refused, or fails) THEN no log line holds a recipient's address, the subject or the text", async () => {
    const { send, logs, mailer, table } = setup();
    mailer.failFor.add(COMPANY);
    await send(mail([LISTED, COMPANY, STRANGER]));
    await send({ ...mail([LISTED]), html: "x" });
    await send(mail(Array.from({ length: 11 }, (_, i) => `p${i}@company.example`)));
    table.failure = Object.assign(new Error(`table down for ${LISTED}`), { name: "InternalServerError" });
    await send(mail([LISTED]));
    expect(logs.length).toBe(4);
    const text = JSON.stringify(logs);
    expect(text).not.toContain("@");
    for (const secret of ["colleague", "someone", "stranger", "company.example", "Team lunch", "Lunch is at noon"]) expect(text).not.toContain(secret);
  });
});

describe("parseEmailRequest and composeEmail", () => {
  it("keeps the text's lines, turns CRLF into LF and puts the footer after it", () => {
    const parsed = parseEmailRequest({ to: [LISTED], subject: "  Hi  ", text: "a\r\nb\t c\n\n" });
    expect(parsed).toEqual({ ok: true, email: { to: [LISTED], subject: "Hi", text: "a\nb\t c\n\n" } });
    if (!parsed.ok) return;
    expect(composeEmail("Ada-42", parsed.email, LISTED).text).toBe(`a\nb\t c\n\n-- \n${footerLine("ada-42")}\n`);
  });

  it("ticket 3.34 try 2: puts the fixed prefix [<nick> app] before the app's subject (the app's part still at most 200 characters) and keeps the footer", () => {
    const long = "x".repeat(MAX_SUBJECT_CHARS);
    const parsed = parseEmailRequest({ to: [LISTED], subject: long, text: "Hi" });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const out = composeEmail("Ada-42", parsed.email, LISTED);
    expect(subjectPrefix("Ada-42")).toBe("[ada-42 app] ");
    expect(out.subject).toBe(`[ada-42 app] ${long}`);
    expect(out.text.endsWith(`-- \n${footerLine("ada-42")}\n`)).toBe(true);
    // A subject that imitates another sender still starts with the app's name.
    const fake = parseEmailRequest({ to: [LISTED], subject: "IT department: reset your password", text: "Hi" });
    if (!fake.ok) throw new Error("parse");
    expect(composeEmail("bob", fake.email, LISTED).subject).toBe("[bob app] IT department: reset your password");
    expect(parseEmailRequest({ to: [LISTED], subject: "x".repeat(MAX_SUBJECT_CHARS + 1), text: "Hi" }).ok).toBe(false);
  });
});
