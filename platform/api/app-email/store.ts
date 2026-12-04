// Ticket 3.34: the table and SES side of apps' emails. Items (never an address): `APPEMAIL#<nick>` / `DAY#<day>` (`sent`
// by the email route, `bounces` and `complaints` by the event function, `expiresAt` APP_EMAIL_KEEP_DAYS after the day)
// and `APPEMAIL#<nick>` / `STOP` (3.34 try 2: `bounceTotal`, the permanent bounces since the last turn-on, added by the
// event function; once `status` is set by it the app is stopped and the item is listed on the by-type index as
// "app-email"; a facilitator's "Turn sending back on" deletes the whole item, total included). The allow-list is read by GetItem of `EMAIL#<address>` / `ALLOW`, projected to
// `email` (as the sign-in code request reads it), consistent; the address is only ever a key.
import {
  GetItemCommand,
  UpdateItemCommand,
  type AttributeValue,
  type GetItemCommandOutput,
  type UpdateItemCommandOutput,
} from "@aws-sdk/client-dynamodb";
import { SendEmailCommand, type SendEmailCommandOutput } from "@aws-sdk/client-sesv2";
import { costExpiresAt } from "../app-cost/store.js";
import { allowListKey, appEmailDayKey, appEmailStopKey, settingsKey, type ItemKey } from "../keys.js";
import { CONFIGURATION_SET } from "../settings.js";
import { emailDomainsFromItem } from "../workshop/settings.js";
import { APP_TAG, type AppEmailStore, type AppMailer, type OutgoingEmail } from "./email.js";
import type { EmailEventKind, EmailEventStore } from "./events.js";

/** The by-type index's kind for a stopped app (FACILITATOR_INDEX_TYPES). */
export const APP_EMAIL_LIST_TYPE = "app-email";
/** The `kind` a stop names (projected by the index): why sending stopped. */
export const STOP_KINDS: Record<EmailEventKind, string> = { bounce: "bounces", complaint: "complaints" };

const str = (value: string): AttributeValue => ({ S: value });
const num = (value: number): AttributeValue => ({ N: String(value) });
const keyOf = (key: ItemKey): Record<string, AttributeValue> => ({ pk: str(key.pk), sk: str(key.sk) });
const conditionFailed = (error: unknown): boolean => error instanceof Error && error.name === "ConditionalCheckFailedException";

export interface AppEmailSender {
  send(command: GetItemCommand): Promise<GetItemCommandOutput>;
  send(command: UpdateItemCommand): Promise<UpdateItemCommandOutput>;
}

/** The email route's table access. */
export class DynamoAppEmailStore implements AppEmailStore {
  constructor(
    private readonly client: AppEmailSender,
    private readonly tableName: string,
  ) {}

  async isAllowListed(address: string): Promise<boolean> {
    const output = await this.client.send(
      new GetItemCommand({
        TableName: this.tableName,
        Key: keyOf(allowListKey(address)),
        ConsistentRead: true,
        ProjectionExpression: "#email",
        ExpressionAttributeNames: { "#email": "email" },
      }),
    );
    return output.Item?.["email"]?.S !== undefined;
  }

  async companyDomains(): Promise<string[]> {
    const output = await this.client.send(
      new GetItemCommand({
        TableName: this.tableName,
        Key: keyOf(settingsKey()),
        ConsistentRead: true,
        ProjectionExpression: "#appEmailDomains",
        ExpressionAttributeNames: { "#appEmailDomains": "appEmailDomains" },
      }),
    );
    return emailDomainsFromItem(output.Item);
  }

  async isStopped(app: string): Promise<boolean> {
    const output = await this.client.send(
      new GetItemCommand({
        TableName: this.tableName,
        Key: keyOf(appEmailStopKey(app)),
        ConsistentRead: true,
        ProjectionExpression: "#status",
        ExpressionAttributeNames: { "#status": "status" },
      }),
    );
    // 3.34 try 2: the item may hold only the running bounce total; only a set `status` is a stop.
    return output.Item?.["status"]?.S !== undefined;
  }

  async countEmail(app: string, day: string, limit: number): Promise<boolean> {
    try {
      // One atomic ADD under the limit: parallel requests can never pass it (a lost condition is refused, never retried).
      await this.client.send(
        new UpdateItemCommand({
          TableName: this.tableName,
          Key: keyOf(appEmailDayKey(app, day)),
          UpdateExpression: "SET #type = :type, #day = :day, #expiresAt = :expiresAt ADD #sent :one",
          ConditionExpression: "attribute_not_exists(#sent) OR #sent < :limit",
          ExpressionAttributeNames: { "#type": "type", "#day": "day", "#expiresAt": "expiresAt", "#sent": "sent" },
          ExpressionAttributeValues: { ":type": str("app-email-day"), ":day": str(day), ":expiresAt": num(costExpiresAt(day)), ":one": num(1), ":limit": num(limit) },
        }),
      );
      return true;
    } catch (error) {
      if (conditionFailed(error)) return false;
      throw error;
    }
  }
}

export interface EmailEventSender {
  send(command: UpdateItemCommand): Promise<UpdateItemCommandOutput>;
}

/** The event function's table access. */
export class DynamoEmailEventStore implements EmailEventStore {
  constructor(
    private readonly client: EmailEventSender,
    private readonly tableName: string,
  ) {}

  async countEvent(app: string, day: string, kind: EmailEventKind): Promise<number> {
    const name = kind === "bounce" ? "bounces" : "complaints";
    const output = await this.client.send(
      new UpdateItemCommand({
        TableName: this.tableName,
        Key: keyOf(appEmailDayKey(app, day)),
        UpdateExpression: "SET #type = :type, #day = :day, #expiresAt = :expiresAt ADD #count :one",
        ExpressionAttributeNames: { "#type": "type", "#day": "day", "#expiresAt": "expiresAt", "#count": name },
        ExpressionAttributeValues: { ":type": str("app-email-day"), ":day": str(day), ":expiresAt": num(costExpiresAt(day)), ":one": num(1) },
        ReturnValues: "UPDATED_NEW",
      }),
    );
    const count = Number(output.Attributes?.[name]?.N);
    return Number.isFinite(count) ? count : 1;
  }

  async countBounceTotal(app: string): Promise<number> {
    const output = await this.client.send(
      new UpdateItemCommand({
        TableName: this.tableName,
        Key: keyOf(appEmailStopKey(app)),
        UpdateExpression: "ADD #bounceTotal :one",
        ExpressionAttributeNames: { "#bounceTotal": "bounceTotal" },
        ExpressionAttributeValues: { ":one": num(1) },
        ReturnValues: "UPDATED_NEW",
      }),
    );
    const total = Number(output.Attributes?.["bounceTotal"]?.N);
    return Number.isFinite(total) ? total : 1;
  }

  async stopSending(app: string, kind: EmailEventKind, nowIso: string): Promise<void> {
    try {
      // An update, not a put: the item may already hold the running bounce total, which must stay.
      await this.client.send(
        new UpdateItemCommand({
          TableName: this.tableName,
          Key: keyOf(appEmailStopKey(app)),
          UpdateExpression: "SET #type = :type, #listType = :listType, #nickname = :nickname, #status = :status, #kind = :kind, #createdAt = :createdAt",
          ConditionExpression: "attribute_not_exists(#status)",
          ExpressionAttributeNames: { "#type": "type", "#listType": "listType", "#nickname": "nickname", "#status": "status", "#kind": "kind", "#createdAt": "createdAt" },
          ExpressionAttributeValues: {
            ":type": str("app-email-stop"),
            ":listType": str(APP_EMAIL_LIST_TYPE),
            ":nickname": str(app.toLowerCase()),
            ":status": str("stopped"),
            ":kind": str(STOP_KINDS[kind]),
            ":createdAt": str(nowIso),
          },
        }),
      );
    } catch (error) {
      // Already stopped: the first stop's time and reason stay.
      if (!conditionFailed(error)) throw error;
    }
  }
}

/** The one method of SESv2Client this mailer uses. */
export interface SesSender {
  send(command: SendEmailCommand): Promise<SendEmailCommandOutput>;
}

/** One copy through SES v2: plain text only, the configuration set, the app's tag; no Reply-To. */
export class SesAppMailer implements AppMailer {
  constructor(private readonly client: SesSender) {}

  async send(email: OutgoingEmail): Promise<void> {
    await this.client.send(
      new SendEmailCommand({
        FromEmailAddress: email.from,
        ConfigurationSetName: CONFIGURATION_SET,
        Destination: { ToAddresses: [email.to] },
        Content: {
          Simple: {
            Subject: { Data: email.subject, Charset: "UTF-8" },
            Body: { Text: { Data: email.text, Charset: "UTF-8" } },
          },
        },
        EmailTags: [{ Name: APP_TAG, Value: email.app }],
      }),
    );
  }
}
