import { describe, expect, it } from "vitest";
import { FakeTable } from "../fakes.js";
import type { HttpRequest } from "../http.js";
import { SESSION_COOKIE } from "../session/session.js";
import type { Role } from "../types.js";
import { FakeSettingsTable } from "../workshop/fakes.js";
import { isPublicWebmailDomain, parseEmailDomains, PUBLIC_WEBMAIL_DOMAINS } from "../workshop/settings.js";
import {
  ADMIN_ROUTES,
  BAD_SETTINGS_MESSAGE,
  handleAdminRequest,
  APP_AI_ROUTE,
  APP_SERVERS_ROUTE,
  APP_EMAIL_DOMAINS_ROUTE,
  BAD_APP_AI_MESSAGE,
  BAD_EMAIL_DOMAINS_MESSAGE,
  PUBLIC_WEBMAIL_MESSAGE,
  RESUME_ROUTE,
  SETTINGS_GET_ROUTE,
  SETTINGS_PUT_ROUTE,
  STOP_ROUTE,
  type AdminDeps,
  type AdminLogEntry,
} from "./admin.js";

const NOW = new Date("2026-11-25T10:00:00.000Z");
const NOW_S = NOW.getTime() / 1000;
const token = (n: number): string => Buffer.alloc(32, n).toString("base64url");
const TOKENS: Record<Role, string> = { participant: token(1), facilitator: token(2), admin: token(3) };

function setup() {
  const table = new FakeTable();
  for (const role of ["participant", "facilitator", "admin"] as const) {
    table.profiles.set(`${role}-1`, { id: `${role}-1`, role, group: "blue", step: "clarify", nickname: role, createdAt: "x" });
    table.addSession(TOKENS[role], `${role}-1`, NOW_S + 3600);
  }
  const settings = new FakeSettingsTable();
  const logs: AdminLogEntry[] = [];
  const deps: AdminDeps = { sessions: table, settings, now: () => NOW, log: (e) => logs.push(e) };
  return { table, settings, logs, deps };
}

const VALID = { aiBudgetUsd: 7.5, changeRequestsPerPerson: 3, buildsAtOnce: 10, appDailyCapUsd: 2, allAppsDailyCapUsd: 12 };
const cookie = (role: Role): string[] => [`${SESSION_COOKIE}=${TOKENS[role]}`];
const get = (role?: Role): HttpRequest => ({ routeKey: SETTINGS_GET_ROUTE, ...(role ? { cookies: cookie(role) } : {}) });
const put = (body: unknown, role?: Role, contentType = "application/json"): HttpRequest => ({
  routeKey: SETTINGS_PUT_ROUTE,
  headers: { "content-type": contentType },
  body: JSON.stringify(body),
  ...(role ? { cookies: cookie(role) } : {}),
});
const json = (body: string | undefined): unknown => JSON.parse(body ?? "");

describe("admin settings routes (ticket 3.2)", () => {
  it("serves exactly GET and PUT /api/admin/settings, and (ticket 3.5) POST /api/admin/stop and /api/admin/resume", () => {
    expect([...ADMIN_ROUTES]).toEqual(["GET /api/admin/settings", "PUT /api/admin/settings", "POST /api/admin/stop", "POST /api/admin/resume", "PUT /api/admin/app-ai", "PUT /api/admin/app-servers", "PUT /api/admin/app-email-domains"]);
  });

  it("WHEN no SETTINGS item exists THEN the admin reads the defaults $10, no change limit (0, ticket 3.29) and 15 with Stop off", async () => {
    const { deps, logs } = setup();
    const res = await handleAdminRequest(get("admin"), deps);
    expect(res.statusCode).toBe(200);
    expect(res.headers).toMatchObject({ "content-type": "application/json", "cache-control": "no-store" });
    expect(json(res.body)).toEqual({ aiBudgetUsd: 10, changeRequestsPerPerson: 0, buildsAtOnce: 15, appDailyCapUsd: 1, allAppsDailyCapUsd: 15, stopped: false, appAiEnabled: false, appServersEnabled: false, appEmailDomains: [] });
    expect(logs).toEqual([{ event: "admin", route: "settings-get", outcome: "ok" }]);
  });

  it("WHEN an admin sends valid values THEN they are stored and answered, and the next GET reads them", async () => {
    const { deps, settings, logs } = setup();
    const res = await handleAdminRequest(put(VALID, "admin"), deps);
    expect(res.statusCode).toBe(200);
    expect(json(res.body)).toEqual({ ...VALID, stopped: false, appAiEnabled: false, appServersEnabled: false, appEmailDomains: [] });
    expect(settings.writes).toBe(1);
    expect(settings.item?.["updatedAt"]).toEqual({ S: NOW.toISOString() });
    expect(json((await handleAdminRequest(get("admin"), deps)).body)).toEqual({ ...VALID, stopped: false, appAiEnabled: false, appServersEnabled: false, appEmailDomains: [] });
    expect(logs[0]).toEqual({ event: "admin", route: "settings-put", outcome: "saved" });
  });

  it("keeps Stop as it is when the caps change", async () => {
    const { deps, settings } = setup();
    settings.item = { stopped: { BOOL: true } };
    const res = await handleAdminRequest(put(VALID, "admin"), deps);
    expect(json(res.body)).toEqual({ ...VALID, stopped: true, appAiEnabled: false, appServersEnabled: false, appEmailDomains: [] });
    // A `stopped` in the body is ignored: Stop has its own routes (ticket 3.5).
    await handleAdminRequest(put({ ...VALID, stopped: false }, "admin"), deps);
    expect(settings.item["stopped"]).toEqual({ BOOL: true });
  });

  it("WHEN a participant or facilitator sends PUT or GET THEN the answer is 404 and nothing changes", async () => {
    for (const role of ["participant", "facilitator"] as const) {
      const { deps, settings, logs } = setup();
      settings.item = { aiBudgetUsd: { N: "9" } };
      const before = JSON.stringify(settings.item);
      for (const request of [put(VALID, role), get(role), put({ aiBudgetUsd: 999 }, role), put(VALID, role, "text/plain")]) {
        const res = await handleAdminRequest(request, deps);
        expect(res.statusCode, role).toBe(404);
        expect(json(res.body)).toEqual({ message: "Not found." });
      }
      expect(settings.writes, role).toBe(0);
      expect(JSON.stringify(settings.item)).toBe(before);
      expect(logs.every((l) => l.outcome === "not-found")).toBe(true);
    }
  });

  it("takes the role from the allow-list, not the profile (ticket 3.1)", async () => {
    const { deps, table, settings } = setup();
    // A profile that says admin, behind an allow-list entry that says participant: refused.
    const profile = table.profiles.get("participant-1");
    if (profile === undefined) throw new Error("no profile");
    table.profiles.set("participant-1", { ...profile, role: "admin" });
    expect((await handleAdminRequest(put(VALID, "participant"), deps)).statusCode).toBe(404);
    // An allow-list entry changed to admin: allowed at the next call.
    const email = FakeTable.emailOf("participant-1");
    const entry = table.allow.get(email);
    if (entry === undefined) throw new Error("no entry");
    table.allow.set(email, { ...entry, role: "admin" });
    expect((await handleAdminRequest(put(VALID, "participant"), deps)).statusCode).toBe(200);
    expect(settings.writes).toBe(1);
  });

  it("answers 401 without a session, and signs a removed admin out", async () => {
    const { deps, table, settings, logs } = setup();
    for (const request of [get(), put(VALID)]) expect((await handleAdminRequest(request, deps)).statusCode).toBe(401);
    table.allow.delete(FakeTable.emailOf("admin-1"));
    const res = await handleAdminRequest(put(VALID, "admin"), deps);
    expect(res.statusCode).toBe(401);
    expect(json(res.body)).toEqual({ message: "Please sign in." });
    expect(settings.writes).toBe(0);
    expect(logs.map((l) => l.outcome)).toEqual(["unauthorized", "unauthorized", "removed"]);
  });

  it("WHEN a value is out of range THEN the answer is 400 and nothing is stored", async () => {
    const { deps, settings } = setup();
    const bad: Record<string, unknown>[] = [
      { ...VALID, aiBudgetUsd: -1 },
      { ...VALID, aiBudgetUsd: 50.5 },
      { ...VALID, changeRequestsPerPerson: -1 },
      { ...VALID, changeRequestsPerPerson: 21 },
      { ...VALID, buildsAtOnce: 0 },
      { ...VALID, buildsAtOnce: 31 },
      { ...VALID, buildsAtOnce: 2.5 },
      { ...VALID, aiBudgetUsd: "5" },
      { aiBudgetUsd: 5 },
    ];
    for (const body of bad) {
      const res = await handleAdminRequest(put(body, "admin"), deps);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect((json(res.body) as { message: string }).message).toBe(BAD_SETTINGS_MESSAGE);
    }
    expect(json((await handleAdminRequest(put({ ...VALID, buildsAtOnce: 31 }, "admin"), deps)).body)).toEqual({ message: BAD_SETTINGS_MESSAGE, invalid: ["buildsAtOnce"] });
    // Try 2: the workshop's running-cost cap goes up to $15 a day (raising the ceiling is Franck's call).
    expect(json((await handleAdminRequest(put({ ...VALID, allAppsDailyCapUsd: 15.01 }, "admin"), deps)).body)).toEqual({ message: BAD_SETTINGS_MESSAGE, invalid: ["allAppsDailyCapUsd"] });
    expect(json((await handleAdminRequest(put({ ...VALID, appDailyCapUsd: 5.01 }, "admin"), deps)).body)).toEqual({ message: BAD_SETTINGS_MESSAGE, invalid: ["appDailyCapUsd"] });
    for (const body of ["not json", "[1]"]) {
      const res = await handleAdminRequest({ ...put(VALID, "admin"), body }, deps);
      expect(res.statusCode, body).toBe(400);
      expect(json(res.body)).toEqual({ message: BAD_SETTINGS_MESSAGE });
    }
    expect(settings.writes).toBe(0);
    expect(BAD_SETTINGS_MESSAGE).toBe(
      "Send aiBudgetUsd (0 to 50 dollars), changeRequestsPerPerson (0 to 20, 0 for no limit), buildsAtOnce (1 to 30), appDailyCapUsd (0 to 5 dollars) and allAppsDailyCapUsd (0 to 15 dollars), as numbers.",
    );
  });

  it("refuses a PUT that is not JSON with 415, and answers an unknown route 404", async () => {
    const { deps, settings } = setup();
    expect((await handleAdminRequest(put(VALID, "admin", "text/plain"), deps)).statusCode).toBe(415);
    expect((await handleAdminRequest({ routeKey: "DELETE /api/admin/settings", cookies: cookie("admin") }, deps)).statusCode).toBe(404);
    expect(settings.writes).toBe(0);
  });

  it("answers a table failure 500 with the generic message, logging the error name only", async () => {
    const { deps, settings, logs } = setup();
    settings.failure = Object.assign(new Error("secret detail"), { name: "ProvisionedThroughputExceededException" });
    const res = await handleAdminRequest(get("admin"), deps);
    expect(res.statusCode).toBe(500);
    expect(json(res.body)).toEqual({ message: "Something went wrong. Please try again in a moment." });
    expect(logs).toEqual([{ event: "admin", route: "settings-get", outcome: "failed", error: "ProvisionedThroughputExceededException" }]);
  });
});

const post = (routeKey: string, role?: Role, contentType = "application/json"): HttpRequest => ({
  routeKey,
  headers: { "content-type": contentType },
  body: "{}",
  ...(role ? { cookies: cookie(role) } : {}),
});

describe("global Stop and Resume (ticket 3.5)", () => {
  it("WHEN the admin presses Stop THEN Stop is on (with its time) and the caps stay; WHEN Resume THEN it is off again", async () => {
    const { deps, settings, logs } = setup();
    settings.item = { aiBudgetUsd: { N: "8" } };
    const stopped = await handleAdminRequest(post(STOP_ROUTE, "admin"), deps);
    expect(stopped.statusCode).toBe(200);
    expect(json(stopped.body)).toEqual({ aiBudgetUsd: 8, changeRequestsPerPerson: 0, buildsAtOnce: 15, appDailyCapUsd: 1, allAppsDailyCapUsd: 15, stopped: true, appAiEnabled: false, appServersEnabled: false, appEmailDomains: [] });
    expect(settings.item).toMatchObject({ stopped: { BOOL: true }, stoppedAt: { S: NOW.toISOString() }, aiBudgetUsd: { N: "8" } });
    // Pressed twice: still on, no harm.
    expect((await handleAdminRequest(post(STOP_ROUTE, "admin"), deps)).statusCode).toBe(200);
    const resumed = await handleAdminRequest(post(RESUME_ROUTE, "admin"), deps);
    expect(resumed.statusCode).toBe(200);
    expect(json(resumed.body)).toEqual({ aiBudgetUsd: 8, changeRequestsPerPerson: 0, buildsAtOnce: 15, appDailyCapUsd: 1, allAppsDailyCapUsd: 15, stopped: false, appAiEnabled: false, appServersEnabled: false, appEmailDomains: [] });
    expect(settings.item).toMatchObject({ stopped: { BOOL: false }, resumedAt: { S: NOW.toISOString() } });
    expect(logs.map((l) => [l.route, l.outcome])).toEqual([
      ["stop", "stopped"],
      ["stop", "stopped"],
      ["resume", "resumed"],
    ]);
    // Caps saved while stopped keep Stop on.
    await handleAdminRequest(post(STOP_ROUTE, "admin"), deps);
    expect(json((await handleAdminRequest(put(VALID, "admin"), deps)).body)).toEqual({ ...VALID, stopped: true, appAiEnabled: false, appServersEnabled: false, appEmailDomains: [] });
  });

  it("criterion 5: WHEN a non-admin calls Stop or Resume THEN the answer is 404 and nothing changes", async () => {
    for (const role of ["participant", "facilitator"] as const) {
      const { deps, settings, logs } = setup();
      for (const request of [post(STOP_ROUTE, role), post(RESUME_ROUTE, role), post(STOP_ROUTE, role, "text/plain")]) {
        const res = await handleAdminRequest(request, deps);
        expect(res.statusCode, role).toBe(404);
        expect(json(res.body)).toEqual({ message: "Not found." });
      }
      expect(settings.writes, role).toBe(0);
      expect(settings.item).toBeUndefined();
      expect(logs.every((l) => l.outcome === "not-found")).toBe(true);
    }
  });

  it("answers 401 without a session, 415 to the admin without JSON, and 500 when the table fails", async () => {
    const { deps, settings, logs } = setup();
    for (const route of [STOP_ROUTE, RESUME_ROUTE]) expect((await handleAdminRequest(post(route), deps)).statusCode).toBe(401);
    expect((await handleAdminRequest(post(STOP_ROUTE, "admin", "text/plain"), deps)).statusCode).toBe(415);
    expect(settings.writes).toBe(0);
    settings.failure = Object.assign(new Error("secret detail"), { name: "InternalServerError" });
    expect((await handleAdminRequest(post(RESUME_ROUTE, "admin"), deps)).statusCode).toBe(500);
    expect(logs.at(-1)).toEqual({ event: "admin", route: "resume", outcome: "failed", error: "InternalServerError" });
  });
});

describe("the switch Apps may use AI (ticket 3.21)", () => {
  const appAi = (body: unknown, role?: Role, contentType = "application/json"): HttpRequest => ({
    routeKey: APP_AI_ROUTE,
    headers: { "content-type": contentType },
    body: JSON.stringify(body),
    ...(role ? { cookies: cookie(role) } : {}),
  });

  it("WHEN no SETTINGS item exists THEN the switch reads off (off by default)", async () => {
    const { deps } = setup();
    expect(json((await handleAdminRequest(get("admin"), deps)).body)).toMatchObject({ appAiEnabled: false, appServersEnabled: false, appEmailDomains: [] });
  });

  it("WHEN the admin turns it on THEN it is stored with its time, the caps and Stop stay, and off again turns it off", async () => {
    const { deps, settings, logs } = setup();
    settings.item = { aiBudgetUsd: { N: "8" }, stopped: { BOOL: true } };
    const on = await handleAdminRequest(appAi({ enabled: true }, "admin"), deps);
    expect(on.statusCode).toBe(200);
    expect(json(on.body)).toEqual({ aiBudgetUsd: 8, changeRequestsPerPerson: 0, buildsAtOnce: 15, appDailyCapUsd: 1, allAppsDailyCapUsd: 15, stopped: true, appAiEnabled: true, appServersEnabled: false, appEmailDomains: [] });
    expect(settings.item["appAiChangedAt"]).toEqual({ S: NOW.toISOString() });
    const off = await handleAdminRequest(appAi({ enabled: false }, "admin"), deps);
    expect(json(off.body)).toMatchObject({ stopped: true, appAiEnabled: false, appServersEnabled: false, appEmailDomains: [] });
    expect(logs.map((l) => [l.route, l.outcome])).toEqual([
      ["app-ai", "app-ai-on"],
      ["app-ai", "app-ai-off"],
    ]);
  });

  it("WHEN the body is not {enabled: true|false} THEN 400 and nothing is stored; not JSON is 415", async () => {
    const { deps, settings } = setup();
    for (const body of [{}, { enabled: "yes" }, { enabled: 1 }, null, []]) {
      const res = await handleAdminRequest(appAi(body, "admin"), deps);
      expect(res.statusCode).toBe(400);
      expect(json(res.body)).toEqual({ message: BAD_APP_AI_MESSAGE });
    }
    expect((await handleAdminRequest(appAi({ enabled: true }, "admin", "text/plain"), deps)).statusCode).toBe(415);
    expect(settings.writes).toBe(0);
  });

  it("WHEN a participant or facilitator flips it THEN 404 and nothing changes; without a session 401", async () => {
    const { deps, settings } = setup();
    for (const role of ["participant", "facilitator"] as const) expect((await handleAdminRequest(appAi({ enabled: true }, role), deps)).statusCode).toBe(404);
    expect((await handleAdminRequest(appAi({ enabled: true }), deps)).statusCode).toBe(401);
    expect(settings.writes).toBe(0);
  });
});

describe("the switch Apps may run server code (ticket 3.32 try 2, finding F)", () => {
  const appServers = (body: unknown, role?: Role): HttpRequest => ({
    routeKey: APP_SERVERS_ROUTE,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    ...(role ? { cookies: cookie(role) } : {}),
  });

  it("WHEN no SETTINGS item exists THEN server code reads off (off by default)", async () => {
    const { deps } = setup();
    expect(json((await handleAdminRequest(get("admin"), deps)).body)).toMatchObject({ appServersEnabled: false });
  });

  it("WHEN the admin turns it on THEN it is stored with its time, apps' AI stays as it was, and off turns it off", async () => {
    const { deps, settings, logs } = setup();
    const on = await handleAdminRequest(appServers({ enabled: true }, "admin"), deps);
    expect(json(on.body)).toMatchObject({ appAiEnabled: false, appServersEnabled: true, appEmailDomains: [] });
    expect(settings.item?.["appServersChangedAt"]).toEqual({ S: NOW.toISOString() });
    const off = await handleAdminRequest(appServers({ enabled: false }, "admin"), deps);
    expect(json(off.body)).toMatchObject({ appServersEnabled: false });
    expect(logs.map((l) => [l.route, l.outcome])).toEqual([
      ["app-servers", "app-servers-on"],
      ["app-servers", "app-servers-off"],
    ]);
  });

  it("refuses a bad body, and anyone but the admin", async () => {
    const { deps, settings } = setup();
    expect((await handleAdminRequest(appServers({ enabled: "yes" }, "admin"), deps)).statusCode).toBe(400);
    for (const role of ["participant", "facilitator"] as const) expect((await handleAdminRequest(appServers({ enabled: true }, role), deps)).statusCode).toBe(404);
    expect((await handleAdminRequest(appServers({ enabled: true }), deps)).statusCode).toBe(401);
    expect(settings.writes).toBe(0);
  });
});

describe("the company's email domains (ticket 3.34)", () => {
  const domains = (body: unknown, role?: Role, contentType = "application/json"): HttpRequest => ({
    routeKey: APP_EMAIL_DOMAINS_ROUTE,
    headers: { "content-type": contentType },
    body: JSON.stringify(body),
    ...(role ? { cookies: cookie(role) } : {}),
  });

  it("WHEN no SETTINGS item exists THEN no domain is set (empty by default)", async () => {
    const { deps } = setup();
    expect(json((await handleAdminRequest(get("admin"), deps)).body)).toMatchObject({ appEmailDomains: [] });
  });

  it("WHEN the admin saves domains THEN they are stored trimmed, lower-cased and once each, with their time; the caps stay", async () => {
    const { deps, settings, logs } = setup();
    settings.item = { aiBudgetUsd: { N: "8" } };
    const res = await handleAdminRequest(domains({ domains: [" Example.COM ", "example.com", "mail.example.org"] }, "admin"), deps);
    expect(res.statusCode).toBe(200);
    expect(json(res.body)).toMatchObject({ aiBudgetUsd: 8, appEmailDomains: ["example.com", "mail.example.org"] });
    expect(settings.item["appEmailDomainsChangedAt"]).toEqual({ S: NOW.toISOString() });
    expect(json((await handleAdminRequest(domains({ domains: [] }, "admin"), deps)).body)).toMatchObject({ appEmailDomains: [] });
    expect(logs.map((l) => l.outcome)).toEqual(["app-email-domains-saved", "app-email-domains-saved"]);
  });

  it("WHEN the body is not a list of up to 10 domains THEN 400 and nothing is stored; not JSON is 415", async () => {
    const { deps, settings } = setup();
    const eleven = Array.from({ length: 11 }, (_, i) => `d${i}.example.com`);
    for (const body of [{}, { domains: "example.com" }, { domains: ["ada@example.com"] }, { domains: ["localhost"] }, { domains: [1] }, { domains: eleven }]) {
      const res = await handleAdminRequest(domains(body, "admin"), deps);
      expect(res.statusCode).toBe(400);
      expect(json(res.body)).toEqual({ message: BAD_EMAIL_DOMAINS_MESSAGE });
    }
    expect((await handleAdminRequest(domains({ domains: [] }, "admin", "text/plain"), deps)).statusCode).toBe(415);
    expect(settings.writes).toBe(0);
  });

  it("ticket 3.34 try 2: WHEN a domain is a public webmail domain THEN 400 with its own message and nothing is stored", async () => {
    const { deps, settings } = setup();
    for (const domain of [...PUBLIC_WEBMAIL_DOMAINS.map((d) => d.replace("*", "de")), "GMail.com", "gmx.de", "gmx.net", "gmx.at", "yandex.ru", "yandex.com", "mail.gmail.com"]) {
      const res = await handleAdminRequest(domains({ domains: ["company.example", domain] }, "admin"), deps);
      expect(res.statusCode, domain).toBe(400);
      expect(json(res.body)).toEqual({ message: PUBLIC_WEBMAIL_MESSAGE });
    }
    expect(PUBLIC_WEBMAIL_MESSAGE).toContain("gmail.com");
    expect(settings.writes).toBe(0);
    // Look-alikes that are not webmail stay allowed.
    for (const domain of ["gmxcorp.example", "notgmail.com", "outlook.company.example"]) {
      expect(parseEmailDomains([domain]), domain).toEqual({ ok: true, domains: [domain] });
    }
    expect(parseEmailDomains(["gmail.com"])).toEqual({ ok: false, reason: "webmail" });
    expect(parseEmailDomains(["localhost"])).toEqual({ ok: false, reason: "invalid" });
  });

  it("ticket 3.34 try 3: WHEN a domain is a country domain of a wildcard webmail family or one of the added services THEN it is refused; a company domain that only contains the name is allowed", () => {
    for (const domain of [
      "hotmail.fr",
      "outlook.de",
      "yahoo.co.uk",
      "live.fr",
      "gmx.co.uk",
      "yahoo.com.br",
      "mail.yahoo.co.uk",
      "t-online.de",
      "posteo.de",
      "freenet.de",
      "msn.com",
      "mail.com",
      "zoho.com",
      "tutanota.com",
      "ymail.com",
    ]) {
      expect(isPublicWebmailDomain(domain), domain).toBe(true);
      expect(parseEmailDomains([domain]), domain).toEqual({ ok: false, reason: "webmail" });
    }
    // `<name>.<sld>.<cctld>` only with sld co, com, net or org: a company's own domain named after a service stays allowed.
    for (const domain of ["gmx.mycorp.com", "notgmail.com", "yahoo.mycorp.de", "outlook.company.example", "gmail.com.mycorp.de", "hotmailer.fr"]) {
      expect(isPublicWebmailDomain(domain), domain).toBe(false);
      expect(parseEmailDomains([domain]), domain).toEqual({ ok: true, domains: [domain] });
    }
  });

  it("WHEN a participant or facilitator sets them THEN 404 and nothing changes; without a session 401", async () => {
    const { deps, settings } = setup();
    for (const role of ["participant", "facilitator"] as const) expect((await handleAdminRequest(domains({ domains: ["example.com"] }, role), deps)).statusCode).toBe(404);
    expect((await handleAdminRequest(domains({ domains: ["example.com"] }), deps)).statusCode).toBe(401);
    expect(settings.writes).toBe(0);
  });
});
