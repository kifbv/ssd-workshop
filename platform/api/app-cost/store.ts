// Ticket 3.33: the running-cost figures' table side. One item per app and UTC day (`APPCOST#<nickname>` /
// `DAY#<YYYY-MM-DD>`) and one for all apps (`APPCOST_TOTAL` / `DAY#<YYYY-MM-DD>`), each `costUsd` (dollars, 1e-8),
// `day`, `listType` "app-cost" (the dashboard lists them through the sparse by-type index, never a Scan) and
// `expiresAt` (TTL, APP_COST_KEEP_DAYS after the day). A new day is a new item: no counter is ever reset, so no
// day condition is needed.
//
// A reservation adds to both items in one TransactWriteItems, each only while it is under its cap
// (`attribute_not_exists(#costUsd) OR #costUsd < :cap`): parallel calls pass a cap by at most one call each, never more
// (as ticket 3.21's AI budgets). A settlement or a write's storage cost adds without a condition (ADD), one UpdateItem
// per item, never in a transaction with other apps' items. Writers (each role's `dynamodb:Attributes` lists exactly
// APP_COST_WRITE_ATTRIBUTES, infra/lib/config.ts): the AI tasks, the server router, the schedule tick, the data and
// media APIs. Only the facilitator role reads them (the index).
import {
  GetItemCommand,
  TransactWriteItemsCommand,
  UpdateItemCommand,
  type AttributeValue,
  type GetItemCommandOutput,
  type TransactWriteItem,
  type TransactWriteItemsCommandOutput,
  type UpdateItemCommandOutput,
} from "@aws-sdk/client-dynamodb";
import { appCostKey, appCostTotalKey, type ItemKey } from "../keys.js";
import { readSettings } from "../workshop/store.js";
import { capsOf, pauseBeforeCostRetry, roundUsd, type AppCostCaps, type AppCostStore, type CapRefusal } from "./meter.js";

/** The listed kind on the by-type index (FACILITATOR_INDEX_TYPES in infra/lib/config.ts). */
export const APP_COST_LIST_TYPE = "app-cost";
/** Each day's items are deleted (TTL) this many days after the day ends; the dashboard shows today only. */
export const APP_COST_KEEP_DAYS = 3;

/** The methods of DynamoDBClient the figures use. */
export interface AppCostSender {
  send(command: GetItemCommand): Promise<GetItemCommandOutput>;
  send(command: TransactWriteItemsCommand): Promise<TransactWriteItemsCommandOutput>;
  send(command: UpdateItemCommand): Promise<UpdateItemCommandOutput>;
}

const str = (value: string): AttributeValue => ({ S: value });
const num = (value: number): AttributeValue => ({ N: String(value) });
const keyOf = (key: ItemKey): Record<string, AttributeValue> => ({ pk: str(key.pk), sk: str(key.sk) });

/** `expiresAt` of a day's items: midnight UTC after the day, plus APP_COST_KEEP_DAYS (seconds since 1970). */
export const costExpiresAt = (day: string): number => Math.floor(Date.parse(`${day}T00:00:00.000Z`) / 1000) + (1 + APP_COST_KEEP_DAYS) * 86_400;

/**
 * One figure's update: `costUsd` grows by `usd` (ADD creates it at `usd`), the listing and TTL attributes are set. With
 * a cap, only while the figure is under it.
 */
export function costUpdate(tableName: string, key: ItemKey, day: string, usd: number, nowIso: string, cap?: number): NonNullable<TransactWriteItem["Update"]> {
  return {
    TableName: tableName,
    Key: keyOf(key),
    UpdateExpression: "SET #type = :type, #listType = :listType, #day = :day, #expiresAt = :expiresAt, #updatedAt = :now ADD #costUsd :cost",
    ...(cap === undefined ? {} : { ConditionExpression: "attribute_not_exists(#costUsd) OR #costUsd < :cap" }),
    ExpressionAttributeNames: { "#type": "type", "#listType": "listType", "#day": "day", "#expiresAt": "expiresAt", "#updatedAt": "updatedAt", "#costUsd": "costUsd" },
    ExpressionAttributeValues: {
      ":type": str(APP_COST_LIST_TYPE),
      ":listType": str(APP_COST_LIST_TYPE),
      ":day": str(day),
      ":expiresAt": num(costExpiresAt(day)),
      ":now": str(nowIso),
      ":cost": num(roundUsd(usd)),
      ...(cap === undefined ? {} : { ":cap": num(cap) }),
    },
  };
}

/**
 * A plain UpdateItem on an item that a transaction is writing at that moment fails with TransactionConflictException,
 * which the SDK does not retry (try 2). The update was not applied, so another try cannot count twice: up to
 * ADD_ATTEMPTS tries in all, with a random 20 to 80 ms pause between them.
 */
export const ADD_ATTEMPTS = 5;

/** Calls `send` again after each TransactionConflictException, at most ADD_ATTEMPTS times in all; any other error is thrown at once. */
export async function sendRetryingConflicts<T>(send: () => Promise<T>, pause: () => Promise<void>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await send();
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "TransactionConflictException" || attempt >= ADD_ATTEMPTS) throw error;
      await pause();
    }
  }
}

/** The cancellation reasons' codes of a cancelled transaction, or undefined for any other error. */
export function cancellationCodes(error: unknown): (string | undefined)[] | undefined {
  if (!(error instanceof Error) || error.name !== "TransactionCanceledException") return undefined;
  return ((error as { CancellationReasons?: { Code?: string }[] }).CancellationReasons ?? []).map((r) => r.Code);
}

export class DynamoAppCostStore implements AppCostStore {
  constructor(
    private readonly client: AppCostSender,
    private readonly tableName: string,
    private readonly now: () => Date = () => new Date(),
    /** Waits before another try of an add after a TransactionConflict (tests pass no wait). */
    private readonly pause: () => Promise<void> = () => pauseBeforeCostRetry(),
  ) {}

  async caps(): Promise<AppCostCaps> {
    return capsOf(await readSettings(this.client, this.tableName));
  }

  /** The two reservation updates (also part of the AI tasks' transaction, ../app-ai/store.ts). */
  reserveItems(nickname: string, day: string, usd: number, caps: AppCostCaps): [TransactWriteItem, TransactWriteItem] {
    const nowIso = this.now().toISOString();
    return [
      { Update: costUpdate(this.tableName, appCostKey(nickname, day), day, usd, nowIso, caps.appUsd) },
      { Update: costUpdate(this.tableName, appCostTotalKey(day), day, usd, nowIso, caps.allAppsUsd) },
    ];
  }

  async reserve(nickname: string, day: string, usd: number, caps: AppCostCaps): Promise<"reserved" | CapRefusal | "conflict"> {
    try {
      await this.client.send(new TransactWriteItemsCommand({ TransactItems: this.reserveItems(nickname, day, usd, caps) }));
      return "reserved";
    } catch (error) {
      const codes = cancellationCodes(error);
      if (codes === undefined) throw error;
      if (codes[0] === "ConditionalCheckFailed") return "app-limit";
      if (codes[1] === "ConditionalCheckFailed") return "workshop-limit";
      if (codes.includes("TransactionConflict")) return "conflict";
      throw error;
    }
  }

  async add(nickname: string, day: string, usd: number): Promise<void> {
    const cost = roundUsd(usd);
    if (cost === 0) return;
    const nowIso = this.now().toISOString();
    // Each item on its own (never a transaction across apps' items, which would cancel each other's), tried again while a
    // reservation's transaction holds it (TransactionConflict): a dropped add would undercount, a dropped settlement overcount.
    const results = await Promise.allSettled(
      [appCostKey(nickname, day), appCostTotalKey(day)].map((key) =>
        sendRetryingConflicts(() => this.client.send(new UpdateItemCommand(costUpdate(this.tableName, key, day, cost, nowIso))), this.pause),
      ),
    );
    const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed !== undefined) throw failed.reason;
  }
}
