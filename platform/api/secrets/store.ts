// Where an app's secrets live (ticket 3.31). The rules are in ./secrets.ts.
//
// The value: an SSM SecureString parameter at `/ssd-workshop/apps/<lower-cased nickname>/<NAME>`, encrypted with the
// AWS-managed key `aws/ssm`, standard tier (no cost). The date it was set: the table item `APPSECRET#<nickname>` /
// `SECRET#<NAME>` (`setAt` only), because the function may not read parameters back (no `ssm:GetParameter*`, not even
// without decryption, and no account-wide `ssm:DescribeParameters`; decision "(3.31) Set-on dates").
//
// Rights (infra/lib/api-stack.ts): `ssm:PutParameter` and `ssm:DeleteParameter` on `parameter/ssd-workshop/apps/*`; in the
// table, Query (`pk`, `sk`, `setAt` projected), PutItem and DeleteItem in `APPSECRET#*` only, returning nothing. Since
// ticket 3.32 the item also holds the value's fingerprint (`bytes`, `window`, `salt`, `hash`), which only the deployer reads.
import {
  DeleteItemCommand,
  PutItemCommand,
  QueryCommand,
  type AttributeValue,
  type DeleteItemCommandOutput,
  type PutItemCommandOutput,
  type QueryCommandOutput,
} from "@aws-sdk/client-dynamodb";
import {
  DeleteParameterCommand,
  PutParameterCommand,
  type DeleteParameterCommandOutput,
  type PutParameterCommandOutput,
} from "@aws-sdk/client-ssm";
import { APP_SECRET_PREFIX, appSecretKey, appSecretsPk } from "../keys.js";
import { appSecretParameter } from "../settings.js";
import { fingerprintOf } from "./fingerprint.js";
import type { SecretStore, StoredSecret } from "./secrets.js";

/** The methods of SSMClient this store uses, so tests can stub it. */
export interface SecretParameterSender {
  send(command: PutParameterCommand): Promise<PutParameterCommandOutput>;
  send(command: DeleteParameterCommand): Promise<DeleteParameterCommandOutput>;
}

/** The methods of DynamoDBClient this store uses. */
export interface SecretDateSender {
  send(command: QueryCommand): Promise<QueryCommandOutput>;
  send(command: PutItemCommand): Promise<PutItemCommandOutput>;
  send(command: DeleteItemCommand): Promise<DeleteItemCommandOutput>;
}

/** The table attributes the secrets function may write or read in `APPSECRET#*` (infra/lib/config.ts names the same). */
export const SECRET_DATE_ATTRIBUTES = ["pk", "sk", "setAt", "bytes", "window", "salt", "hash"] as const;

/** A listing reads at most this many pages (an app keeps at most 20 secrets: one page). */
const MAX_PAGES = 5;

const str = (value: string): AttributeValue => ({ S: value });

export class AwsSecretStore implements SecretStore {
  constructor(
    private readonly parameters: SecretParameterSender,
    private readonly table: SecretDateSender,
    private readonly tableName: string,
  ) {}

  async list(nickname: string): Promise<StoredSecret[]> {
    const found: StoredSecret[] = [];
    let startKey: Record<string, AttributeValue> | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const output: QueryCommandOutput = await this.table.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "#pk = :pk AND begins_with(#sk, :prefix)",
          ProjectionExpression: "#sk, #setAt",
          ExpressionAttributeNames: { "#pk": "pk", "#sk": "sk", "#setAt": "setAt" },
          ExpressionAttributeValues: { ":pk": str(appSecretsPk(nickname)), ":prefix": str(APP_SECRET_PREFIX) },
          Select: "SPECIFIC_ATTRIBUTES",
          ConsistentRead: true,
          ...(startKey === undefined ? {} : { ExclusiveStartKey: startKey }),
        }),
      );
      for (const item of output.Items ?? []) {
        const sk = item["sk"]?.S;
        const setAt = item["setAt"]?.S;
        if (sk?.startsWith(APP_SECRET_PREFIX) === true && setAt !== undefined) found.push({ name: sk.slice(APP_SECRET_PREFIX.length), setAt });
      }
      startKey = output.LastEvaluatedKey;
      if (startKey === undefined) break;
    }
    return found;
  }

  async save(nickname: string, name: string, value: string, setAtIso: string): Promise<void> {
    // No KeyId: the AWS-managed key aws/ssm (no cost). Standard tier: free, values up to 4 KB.
    await this.parameters.send(
      new PutParameterCommand({ Name: appSecretParameter(nickname, name), Value: value, Type: "SecureString", Overwrite: true, Tier: "Standard" }),
    );
    const key = appSecretKey(nickname, name);
    // Ticket 3.32: the value's fingerprint (length, rolling hash, salt, salted SHA-256; never the value) for the deploy
    // check, which refuses a build whose files hold it (./fingerprint.ts). None for a value under 8 bytes.
    const print = fingerprintOf(value);
    const printItem: Record<string, AttributeValue> =
      print === undefined ? {} : { bytes: { N: String(print.bytes) }, window: { N: String(print.window) }, salt: str(print.salt), hash: str(print.hash) };
    await this.table.send(
      new PutItemCommand({
        TableName: this.tableName,
        Item: { pk: str(key.pk), sk: str(key.sk), setAt: str(setAtIso), ...printItem },
        ReturnValues: "NONE",
      }),
    );
  }

  async remove(nickname: string, name: string): Promise<void> {
    try {
      await this.parameters.send(new DeleteParameterCommand({ Name: appSecretParameter(nickname, name) }));
    } catch (error) {
      if (!(error instanceof Error && error.name === "ParameterNotFound")) throw error;
    }
    const key = appSecretKey(nickname, name);
    await this.table.send(new DeleteItemCommand({ TableName: this.tableName, Key: { pk: str(key.pk), sk: str(key.sk) }, ReturnValues: "NONE" }));
  }
}
