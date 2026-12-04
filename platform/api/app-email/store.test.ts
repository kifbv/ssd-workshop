// Ticket 3.34: the email items' DynamoDB requests and the SES call against stub clients: every placeholder defined and
// used, every name inside its role's IAM list (infra/lib/config.ts), the atomic day count under its limit, and SES's
// sender, configuration set, plain text and app tag.
import { GetItemCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import { describe, expect, it } from "vitest";
import {
  APP_EMAIL_ALLOW_READ_ATTRIBUTES,
  APP_EMAIL_EVENT_UPDATE_ATTRIBUTES,
  APP_EMAIL_LEADING_KEYS,
  APP_EMAIL_ROUTE_READ_ATTRIBUTES,
  APP_EMAIL_ROUTE_UPDATE_ATTRIBUTES,
  APP_EMAIL_SETTINGS_READ_ATTRIBUTES,
  BY_TYPE_INDEX_ATTRIBUTES,
  FACILITATOR_INDEX_TYPES,
  SES_CONFIGURATION_SET,
} from "../../../infra/lib/config.js";
import { appEmailDayKey, appEmailStopKey } from "../keys.js";
import { APP_EMAIL_LIST_TYPE, DynamoAppEmailStore, DynamoEmailEventStore, SesAppMailer, type AppEmailSender, type EmailEventSender, type SesSender } from "./store.js";

type Sent = { input: Record<string, unknown> };
const named = (name: string): Error => Object.assign(new Error(name), { name });

function stub<T>(answers: (Record<string, unknown> | Error)[]): { client: T; sent: Sent[] } {
  const sent: Sent[] = [];
  const client = {
    send: async (command: Sent) => {
      sent.push(command);
      const answer = answers.shift();
      if (answer === undefined) throw new Error("unexpected call");
      if (answer instanceof Error) throw answer;
      return { $metadata: {}, ...answer };
    },
  } as unknown as T;
  return { client, sent };
}

interface Part {
  Key?: Record<string, { S?: string }>;
  Item?: Record<string, unknown>;
  UpdateExpression?: string;
  ConditionExpression?: string;
  ProjectionExpression?: string;
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: Record<string, unknown>;
}

/** Placeholders defined and used both ways; every name (keys, item, expressions) inside `allowed`. */
function check(part: Part, allowed: readonly string[]): void {
  const text = `${part.UpdateExpression ?? ""} ${part.ConditionExpression ?? ""} ${part.ProjectionExpression ?? ""}`;
  const used = new Set(text.match(/[#:][A-Za-z_]+/g) ?? []);
  const defined = new Set([...Object.keys(part.ExpressionAttributeNames ?? {}), ...Object.keys(part.ExpressionAttributeValues ?? {})]);
  expect([...used].sort(), text).toEqual([...defined].sort());
  for (const name of [...Object.values(part.ExpressionAttributeNames ?? {}), ...Object.keys(part.Key ?? {}), ...Object.keys(part.Item ?? {})]) expect(allowed, name).toContain(name);
}
const inAppEmail = (part: Part): void => {
  const pk = (part.Key?.["pk"] ?? (part.Item?.["pk"] as { S?: string } | undefined))?.S ?? "";
  expect(APP_EMAIL_LEADING_KEYS.some((p) => pk.startsWith(p.slice(0, -1))), pk).toBe(true);
};

const TABLE = "ssd-workshop-data";
const DAY = "2026-12-04";

describe("ticket 3.34: the email items", () => {
  it("keys an app's day and stop items under APPEMAIL#, which no other app prefix matches", () => {
    expect(appEmailDayKey("Ada-42", DAY)).toEqual({ pk: "APPEMAIL#ada-42", sk: "DAY#2026-12-04" });
    expect(appEmailStopKey("Ada-42")).toEqual({ pk: "APPEMAIL#ada-42", sk: "STOP" });
    for (const other of ["APPEDIT#", "APP#", "APPDATA#", "APPMEDIA#", "APPTOKEN#", "APPSECRET#", "APPCOST#"]) expect("APPEMAIL#ada-42".startsWith(other)).toBe(false);
    expect(FACILITATOR_INDEX_TYPES).toContain(APP_EMAIL_LIST_TYPE);
  });

  it("reads the allow-list entry consistently, projected to email (the address is only the key)", async () => {
    const { client, sent } = stub<AppEmailSender>([{ Item: { email: { S: "x" } } }, {}]);
    const store = new DynamoAppEmailStore(client, TABLE);
    expect(await store.isAllowListed("Colleague@Partner.Example")).toBe(true);
    expect(await store.isAllowListed("nobody@partner.example")).toBe(false);
    const input = sent[0]?.input as Part & { ConsistentRead?: boolean };
    expect(sent[0]).toBeInstanceOf(GetItemCommand);
    expect(input.Key).toEqual({ pk: { S: "EMAIL#colleague@partner.example" }, sk: { S: "ALLOW" } });
    expect(input.ConsistentRead).toBe(true);
    check(input, APP_EMAIL_ALLOW_READ_ATTRIBUTES);
  });

  it("reads the company's domains from SETTINGS (projected) and whether the app is stopped (projected)", async () => {
    const { client, sent } = stub<AppEmailSender>([{ Item: { appEmailDomains: { L: [{ S: "company.example" }, { S: "not a domain" }] } } }, { Item: { status: { S: "stopped" } } }, { Item: { bounceTotal: { N: "2" } } }, {}]);
    const store = new DynamoAppEmailStore(client, TABLE);
    expect(await store.companyDomains()).toEqual(["company.example"]);
    expect(await store.isStopped("Ada-42")).toBe(true);
    // 3.34 try 2: a STOP item holding only the running bounce total is not a stop.
    expect(await store.isStopped("Ada-42")).toBe(false);
    expect(await store.isStopped("Ada-42")).toBe(false);
    check(sent[0]?.input as Part, APP_EMAIL_SETTINGS_READ_ATTRIBUTES);
    check(sent[1]?.input as Part, APP_EMAIL_ROUTE_READ_ATTRIBUTES);
    inAppEmail(sent[1]?.input as Part);
  });

  it("counts an email with one conditional ADD under the limit, and answers false when the condition fails", async () => {
    const { client, sent } = stub<AppEmailSender>([{}, named("ConditionalCheckFailedException"), named("InternalServerError")]);
    const store = new DynamoAppEmailStore(client, TABLE);
    expect(await store.countEmail("Ada-42", DAY, 50)).toBe(true);
    expect(await store.countEmail("Ada-42", DAY, 50)).toBe(false);
    await expect(store.countEmail("Ada-42", DAY, 50)).rejects.toThrow("InternalServerError");
    const input = sent[0]?.input as Part;
    expect(sent[0]).toBeInstanceOf(UpdateItemCommand);
    expect(input.UpdateExpression).toContain("ADD #sent :one");
    expect(input.ConditionExpression).toBe("attribute_not_exists(#sent) OR #sent < :limit");
    expect(input.ExpressionAttributeValues?.[":limit"]).toEqual({ N: "50" });
    check(input, APP_EMAIL_ROUTE_UPDATE_ATTRIBUTES);
    inAppEmail(input);
  });

  it("counts a bounce or complaint with ADD and reads the new count back; adds a bounce to the running total on STOP; sets the stop once (listed, with index-projected names only)", async () => {
    const { client, sent } = stub<EmailEventSender>([{ Attributes: { bounces: { N: "3" } } }, { Attributes: { complaints: { N: "1" } } }, { Attributes: { bounceTotal: { N: "5" } } }, {}, named("ConditionalCheckFailedException")]);
    const store = new DynamoEmailEventStore(client, TABLE);
    expect(await store.countEvent("ada-42", DAY, "bounce")).toBe(3);
    expect(await store.countEvent("ada-42", DAY, "complaint")).toBe(1);
    expect(await store.countBounceTotal("ada-42")).toBe(5);
    await store.stopSending("ada-42", "bounce", "2026-12-04T10:00:00.000Z");
    await store.stopSending("ada-42", "bounce", "2026-12-04T11:00:00.000Z");
    for (const command of sent) {
      expect(command).toBeInstanceOf(UpdateItemCommand);
      check(command.input as Part, APP_EMAIL_EVENT_UPDATE_ATTRIBUTES);
      inAppEmail(command.input as Part);
    }
    for (const command of sent.slice(0, 3)) expect(command.input["ReturnValues"]).toBe("UPDATED_NEW");
    // The running total lives on the STOP item, so a facilitator's turn-on (DeleteItem of STOP) starts it again.
    const total = sent[2]?.input as Part;
    expect(total.Key).toEqual({ pk: { S: "APPEMAIL#ada-42" }, sk: { S: "STOP" } });
    expect(total.UpdateExpression).toBe("ADD #bounceTotal :one");
    const stop = sent[3]?.input as Part;
    expect(stop.Key).toEqual({ pk: { S: "APPEMAIL#ada-42" }, sk: { S: "STOP" } });
    expect(stop.ConditionExpression).toBe("attribute_not_exists(#status)");
    expect(stop.ExpressionAttributeValues).toMatchObject({ ":listType": { S: "app-email" }, ":nickname": { S: "ada-42" }, ":status": { S: "stopped" }, ":kind": { S: "bounces" } });
    // What the dashboard reads of it is projected by the index.
    for (const name of ["nickname", "status", "kind", "createdAt"]) expect(BY_TYPE_INDEX_ATTRIBUTES as readonly string[]).toContain(name);
  });

  it("sends one copy through SES v2: the workshop's sender, its configuration set, plain text only, the app's tag, no Reply-To", async () => {
    const { client, sent } = stub<SesSender>([{ MessageId: "m" }]);
    await new SesAppMailer(client).send({ app: "ada-42", from: '"ada-42 (SSD Workshop app)" <ssd-workshop@rankly.games>', to: "colleague@partner.example", subject: "Hi", text: "Hello" });
    expect(sent[0]).toBeInstanceOf(SendEmailCommand);
    expect(sent[0]?.input).toEqual({
      FromEmailAddress: '"ada-42 (SSD Workshop app)" <ssd-workshop@rankly.games>',
      ConfigurationSetName: SES_CONFIGURATION_SET,
      Destination: { ToAddresses: ["colleague@partner.example"] },
      Content: { Simple: { Subject: { Data: "Hi", Charset: "UTF-8" }, Body: { Text: { Data: "Hello", Charset: "UTF-8" } } } },
      EmailTags: [{ Name: "ssd-workshop-app", Value: "ada-42" }],
    });
  });
});
