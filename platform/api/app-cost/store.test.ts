// Ticket 3.33: the running-cost figures' DynamoDB requests against a stub client: every placeholder defined and used,
// every name inside the writers' IAM list (APP_COST_WRITE_ATTRIBUTES) and partitions (APP_COST_LEADING_KEYS), the caps in
// the conditions, the listing and TTL attributes, and the answers to cancellations.
import { GetItemCommand, TransactWriteItemsCommand, UpdateItemCommand, type TransactWriteItem } from "@aws-sdk/client-dynamodb";
import { describe, expect, it } from "vitest";
import { APP_COST_LEADING_KEYS, APP_COST_WRITE_ATTRIBUTES, FACILITATOR_INDEX_TYPES, SETTINGS_READ_ATTRIBUTES } from "../../../infra/lib/config.js";
import { appCostKey, appCostTotalKey } from "../keys.js";
import { ADD_ATTEMPTS, APP_COST_LIST_TYPE, costExpiresAt, DynamoAppCostStore, type AppCostSender } from "./store.js";

type Sent = { input: unknown };
const named = (name: string, extra: Record<string, unknown> = {}): Error => Object.assign(new Error(name), { name, ...extra });
const cancelled = (codes: string[]): Error => named("TransactionCanceledException", { CancellationReasons: codes.map((Code) => ({ Code })) });

function stub(answers: (Record<string, unknown> | Error)[]): { client: AppCostSender; sent: Sent[] } {
  const sent: Sent[] = [];
  const client = {
    send: async (command: Sent) => {
      sent.push(command);
      const answer = answers.shift();
      if (answer === undefined) throw new Error("unexpected call");
      if (answer instanceof Error) throw answer;
      return { $metadata: {}, ...answer };
    },
  } as unknown as AppCostSender;
  return { client, sent };
}

interface Part {
  Key?: Record<string, { S?: string }>;
  UpdateExpression?: string;
  ConditionExpression?: string;
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: Record<string, { S?: string; N?: string }>;
  ReturnValues?: string;
}

/** Placeholders defined and used both ways; the names inside the IAM list; the partition inside the leading keys. */
function check(part: Part): void {
  const text = `${part.UpdateExpression ?? ""} ${part.ConditionExpression ?? ""}`;
  const used = new Set(text.match(/[#:][A-Za-z_]+/g) ?? []);
  const defined = new Set([...Object.keys(part.ExpressionAttributeNames ?? {}), ...Object.keys(part.ExpressionAttributeValues ?? {})]);
  expect([...used].sort(), text).toEqual([...defined].sort());
  for (const name of [...Object.values(part.ExpressionAttributeNames ?? {}), ...Object.keys(part.Key ?? {})]) expect(APP_COST_WRITE_ATTRIBUTES as readonly string[]).toContain(name);
  const pk = part.Key?.["pk"]?.S ?? "";
  expect(APP_COST_LEADING_KEYS.some((p) => (p.endsWith("*") ? pk.startsWith(p.slice(0, -1)) : pk === p)), pk).toBe(true);
  expect(part.ReturnValues).toBeUndefined();
}

const TABLE = "ssd-workshop-data";
const NOW = new Date("2026-12-04T10:00:00.000Z");
const DAY = "2026-12-04";
const CAPS = { appUsd: 1, allAppsUsd: 15 };

describe("ticket 3.33: the running-cost figures in the table", () => {
  it("keys one item per app and UTC day and one for all apps, which the IAM patterns tell apart", () => {
    expect(appCostKey("Ada-42", DAY)).toEqual({ pk: "APPCOST#ada-42", sk: "DAY#2026-12-04" });
    expect(appCostTotalKey(DAY)).toEqual({ pk: "APPCOST_TOTAL", sk: "DAY#2026-12-04" });
    expect(() => appCostKey("ada", "2026-12-4")).toThrow();
    expect(() => appCostTotalKey("x")).toThrow();
    expect("APPCOST_TOTAL".startsWith("APPCOST#")).toBe(false);
    // Listed on the by-type index for the dashboard; deleted 3 days after the day (TTL).
    expect(FACILITATOR_INDEX_TYPES as readonly string[]).toContain(APP_COST_LIST_TYPE);
    expect(costExpiresAt(DAY)).toBe(Date.parse("2026-12-08T00:00:00.000Z") / 1000);
  });

  it("reserves on both figures in one transaction, each only while under its cap, setting the listing and TTL attributes", async () => {
    const { client, sent } = stub([{}]);
    expect(await new DynamoAppCostStore(client, TABLE, () => NOW).reserve("Ada-42", DAY, 0.000083734, { appUsd: 2, allAppsUsd: 20 })).toBe("reserved");
    expect(sent[0]).toBeInstanceOf(TransactWriteItemsCommand);
    const items = (sent[0]?.input as { TransactItems: TransactWriteItem[] }).TransactItems;
    expect(items.map((i) => Object.keys(i))).toEqual([["Update"], ["Update"]]);
    const [app, all] = items.map((i) => i.Update as Part);
    expect([app?.Key, all?.Key]).toEqual([
      { pk: { S: "APPCOST#ada-42" }, sk: { S: "DAY#2026-12-04" } },
      { pk: { S: "APPCOST_TOTAL" }, sk: { S: "DAY#2026-12-04" } },
    ]);
    for (const [part, cap] of [[app, "2"], [all, "20"]] as const) {
      check(part as Part);
      expect(part?.ConditionExpression).toBe("attribute_not_exists(#costUsd) OR #costUsd < :cap");
      expect(part?.ExpressionAttributeValues?.[":cap"]?.N).toBe(cap);
      expect(part?.UpdateExpression).toContain("ADD #costUsd :cost");
      expect(part?.ExpressionAttributeValues?.[":cost"]?.N).toBe("0.00008373");
      expect(part?.ExpressionAttributeValues?.[":listType"]?.S).toBe("app-cost");
      expect(part?.ExpressionAttributeValues?.[":expiresAt"]?.N).toBe(String(costExpiresAt(DAY)));
    }
  });

  it("names the cap a cancelled reservation hit (the app's first), answers conflict to a lost race, and throws anything else", async () => {
    const answers: [string[], string][] = [
      [["ConditionalCheckFailed", "None"], "app-limit"],
      [["ConditionalCheckFailed", "ConditionalCheckFailed"], "app-limit"],
      [["None", "ConditionalCheckFailed"], "workshop-limit"],
      [["TransactionConflict", "None"], "conflict"],
      [["None", "TransactionConflict"], "conflict"],
    ];
    for (const [codes, expected] of answers) {
      const { client } = stub([cancelled(codes)]);
      expect(await new DynamoAppCostStore(client, TABLE).reserve("ada", DAY, 0.01, CAPS), codes.join()).toBe(expected);
    }
    for (const error of [cancelled(["ValidationError", "None"]), named("ProvisionedThroughputExceededException")]) {
      const { client } = stub([error]);
      await expect(new DynamoAppCostStore(client, TABLE).reserve("ada", DAY, 0.01, CAPS)).rejects.toThrow();
    }
  });

  it("adds (or gives back) on each figure with its own UpdateItem, without a condition, and nothing for 0", async () => {
    const { client, sent } = stub([{}, {}]);
    await new DynamoAppCostStore(client, TABLE, () => NOW).add("Ada-42", DAY, -0.00005);
    expect(sent.map((c) => c.constructor.name)).toEqual(["UpdateItemCommand", "UpdateItemCommand"]);
    for (const command of sent) {
      expect(command).toBeInstanceOf(UpdateItemCommand);
      const part = command.input as Part;
      check(part);
      expect(part.ConditionExpression).toBeUndefined();
      expect(part.ExpressionAttributeValues?.[":cost"]?.N).toBe("-0.00005");
    }
    const failing = stub([{}, named("InternalServerError")]);
    await expect(new DynamoAppCostStore(failing.client, TABLE).add("ada", DAY, 0.01)).rejects.toThrow();
    const none = stub([]);
    await new DynamoAppCostStore(none.client, TABLE).add("ada", DAY, 0);
    expect(none.sent).toEqual([]);
  });

  it("try 2: tries an add again after a TransactionConflict (a reservation on the hot item), once or twice, pausing between, then gives up", async () => {
    // Answers per item: a lost race throws TransactionConflictException on a plain UpdateItem, which the SDK does not retry.
    const keyed = (failures: Record<string, number>) => {
      const sent: string[] = [];
      const client = {
        send: async (command: { input: Part }) => {
          const pk = command.input.Key?.["pk"]?.S ?? "";
          sent.push(pk);
          if ((failures[pk] ?? 0) > 0) {
            failures[pk] = (failures[pk] ?? 0) - 1;
            throw named("TransactionConflictException");
          }
          return { $metadata: {} };
        },
      } as unknown as AppCostSender;
      return { client, sent };
    };
    let pauses = 0;
    const pause = async (): Promise<void> => {
      pauses += 1;
    };
    const once = keyed({ APPCOST_TOTAL: 1 });
    await new DynamoAppCostStore(once.client, TABLE, () => NOW, pause).add("ada", DAY, 0.01);
    expect(once.sent.filter((pk) => pk === "APPCOST_TOTAL")).toHaveLength(2);
    expect(once.sent.filter((pk) => pk === "APPCOST#ada")).toHaveLength(1);
    expect(pauses).toBe(1);
    pauses = 0;
    const twice = keyed({ APPCOST_TOTAL: 2, "APPCOST#ada": 2 });
    await new DynamoAppCostStore(twice.client, TABLE, () => NOW, pause).add("ada", DAY, 0.01);
    expect(twice.sent.filter((pk) => pk === "APPCOST_TOTAL")).toHaveLength(3);
    expect(twice.sent.filter((pk) => pk === "APPCOST#ada")).toHaveLength(3);
    expect(pauses).toBe(4);
    const always = keyed({ APPCOST_TOTAL: 99 });
    await expect(new DynamoAppCostStore(always.client, TABLE, () => NOW, pause).add("ada", DAY, 0.01)).rejects.toThrow("TransactionConflictException");
    expect(always.sent.filter((pk) => pk === "APPCOST_TOTAL")).toHaveLength(ADD_ATTEMPTS);
    // Any other error is not tried again.
    const other = stub([{}, named("InternalServerError")]);
    await expect(new DynamoAppCostStore(other.client, TABLE, () => NOW, pause).add("ada", DAY, 0.01)).rejects.toThrow("InternalServerError");
    expect(other.sent).toHaveLength(2);
  });

  it("reads the caps from the settings (projected to SETTINGS_READ_ATTRIBUTES), $1 and $15 when absent", async () => {
    const { client, sent } = stub([{ Item: { appDailyCapUsd: { N: "2" } } }, {}]);
    const store = new DynamoAppCostStore(client, TABLE);
    expect(await store.caps()).toEqual({ appUsd: 2, allAppsUsd: 15 });
    expect(await store.caps()).toEqual({ appUsd: 1, allAppsUsd: 15 });
    expect(sent[0]).toBeInstanceOf(GetItemCommand);
    const names = Object.values((sent[0]?.input as { ExpressionAttributeNames: Record<string, string> }).ExpressionAttributeNames);
    for (const name of ["appDailyCapUsd", "allAppsDailyCapUsd"]) {
      expect(names).toContain(name);
      expect(SETTINGS_READ_ATTRIBUTES as readonly string[]).toContain(name);
    }
  });
});
