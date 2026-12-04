/**
 * Ticket 3.32: the AWS side of server code. The deployer's `AwsAppServers` makes or updates an app's log group, role
 * and function; `LambdaInvoker` calls them (router, schedule tick); `DynamoServerRegistry` keeps which apps have
 * schedules (`APPSERVERS` / `<nick>`).
 *
 * Rights (infra/lib/apps-stack.ts and api-stack.ts, within the access stack's boundary): the deployer may create only
 * roles named `ssd-workshop-app-server-*` on the `/ssd-workshop/` path WITH the boundary, attach only the
 * `ssd-workshop-app-server` policy, pass only those roles, and change only functions of that name. Nothing is logged here.
 *
 * Ticket 3.32 try 2: the registry item is written FIRST on a deploy (before the log group, role and function), and a
 * removal tries DeleteFunction whatever the registry says, so a failed deploy never leaves a function the router reaches
 * that no removal deletes. A reused role must carry the app's tag and the boundary, or the deploy fails. The first deploy
 * makes the app's server key (decision "(3.32) Server code reaches its own data and media"): the value only in SSM
 * (`appServerKeyParameter`), its SHA-256 on the registry item.
 */
import {
  CreateLogGroupCommand,
  PutRetentionPolicyCommand,
  type CreateLogGroupCommandOutput,
  type PutRetentionPolicyCommandOutput,
} from "@aws-sdk/client-cloudwatch-logs";
import {
  DeleteItemCommand,
  GetItemCommand,
  QueryCommand,
  UpdateItemCommand,
  type AttributeValue,
  type DeleteItemCommandOutput,
  type GetItemCommandOutput,
  type QueryCommandOutput,
  type UpdateItemCommandOutput,
} from "@aws-sdk/client-dynamodb";
import {
  AttachRolePolicyCommand,
  CreateRoleCommand,
  GetRoleCommand,
  type AttachRolePolicyCommandOutput,
  type CreateRoleCommandOutput,
  type GetRoleCommandOutput,
} from "@aws-sdk/client-iam";
import { DeleteParameterCommand, PutParameterCommand, type DeleteParameterCommandOutput, type PutParameterCommandOutput } from "@aws-sdk/client-ssm";
import { randomBytes } from "node:crypto";
import { hashAppToken, newAppToken } from "../app-token/token.js";
import {
  CreateFunctionCommand,
  DeleteFunctionCommand,
  GetFunctionConfigurationCommand,
  InvokeCommand,
  PutFunctionConcurrencyCommand,
  PutFunctionEventInvokeConfigCommand,
  UpdateFunctionCodeCommand,
  UpdateFunctionConfigurationCommand,
  type CreateFunctionCommandOutput,
  type DeleteFunctionCommandOutput,
  type GetFunctionConfigurationCommandOutput,
  type InvokeCommandOutput,
  type PutFunctionConcurrencyCommandOutput,
  type PutFunctionEventInvokeConfigCommandOutput,
  type UpdateFunctionCodeCommandOutput,
  type UpdateFunctionConfigurationCommandOutput,
} from "@aws-sdk/client-lambda";
import type { AppServers } from "../deploy/deploy.js";
import { APP_SECRET_PREFIX, APP_SERVERS_PK, appSecretsPk, appServerKey } from "../keys.js";
import { readFingerprint, type NamedFingerprint } from "../secrets/fingerprint.js";
import { ACCOUNT, APP_SERVER_APP_TAG, APP_SERVER_POLICY_ARN, appSecretFolder, appServerKeyParameter, BOUNDARY_POLICY_ARN, IAM_ROLE_PATH } from "../settings.js";
import {
  appServerName,
  parseSchedules,
  SERVER_LOG_RETENTION_DAYS,
  SERVER_MEMORY_MB,
  SERVER_RESERVED_CONCURRENCY,
  SERVER_TIMEOUT_SECONDS,
  type Schedule,
} from "./limits.js";
import type { ServerCode } from "./package.js";
import type { AppServerInvoker, InvokeResult } from "./router.js";
import type { RegisteredServer, ServerRegistry } from "./ticks.js";

export interface LogsSender {
  send(command: CreateLogGroupCommand, options?: { abortSignal?: AbortSignal }): Promise<CreateLogGroupCommandOutput>;
  send(command: PutRetentionPolicyCommand, options?: { abortSignal?: AbortSignal }): Promise<PutRetentionPolicyCommandOutput>;
}
export interface IamSender {
  send(command: CreateRoleCommand, options?: { abortSignal?: AbortSignal }): Promise<CreateRoleCommandOutput>;
  send(command: AttachRolePolicyCommand, options?: { abortSignal?: AbortSignal }): Promise<AttachRolePolicyCommandOutput>;
  send(command: GetRoleCommand, options?: { abortSignal?: AbortSignal }): Promise<GetRoleCommandOutput>;
}
/** Ticket 3.32 try 2: the app's server key (write and delete only: the deployer never reads a parameter). */
export interface SsmSender {
  send(command: PutParameterCommand, options?: { abortSignal?: AbortSignal }): Promise<PutParameterCommandOutput>;
  send(command: DeleteParameterCommand, options?: { abortSignal?: AbortSignal }): Promise<DeleteParameterCommandOutput>;
}
export interface LambdaSender {
  send(command: CreateFunctionCommand, options?: { abortSignal?: AbortSignal }): Promise<CreateFunctionCommandOutput>;
  send(command: UpdateFunctionCodeCommand, options?: { abortSignal?: AbortSignal }): Promise<UpdateFunctionCodeCommandOutput>;
  send(command: UpdateFunctionConfigurationCommand, options?: { abortSignal?: AbortSignal }): Promise<UpdateFunctionConfigurationCommandOutput>;
  send(command: GetFunctionConfigurationCommand, options?: { abortSignal?: AbortSignal }): Promise<GetFunctionConfigurationCommandOutput>;
  send(command: PutFunctionConcurrencyCommand, options?: { abortSignal?: AbortSignal }): Promise<PutFunctionConcurrencyCommandOutput>;
  send(command: PutFunctionEventInvokeConfigCommand, options?: { abortSignal?: AbortSignal }): Promise<PutFunctionEventInvokeConfigCommandOutput>;
  send(command: DeleteFunctionCommand, options?: { abortSignal?: AbortSignal }): Promise<DeleteFunctionCommandOutput>;
  send(command: InvokeCommand, options?: { abortSignal?: AbortSignal }): Promise<InvokeCommandOutput>;
}
export interface TableSender {
  send(command: QueryCommand, options?: { abortSignal?: AbortSignal }): Promise<QueryCommandOutput>;
  send(command: UpdateItemCommand, options?: { abortSignal?: AbortSignal }): Promise<UpdateItemCommandOutput>;
  send(command: DeleteItemCommand, options?: { abortSignal?: AbortSignal }): Promise<DeleteItemCommandOutput>;
  send(command: GetItemCommand, options?: { abortSignal?: AbortSignal }): Promise<GetItemCommandOutput>;
}

const str = (value: string): AttributeValue => ({ S: value });
const named = (error: unknown, ...names: string[]): boolean => error instanceof Error && names.includes(error.name);
/** The trust policy of an app server role: Lambda only, for this account's functions. */
export const APP_SERVER_TRUST = JSON.stringify({
  Version: "2012-10-17",
  Statement: [{ Effect: "Allow", Principal: { Service: "lambda.amazonaws.com" }, Action: "sts:AssumeRole" }],
});
export const PROJECT_TAG = { project: "ssd-workshop" } as const;
/** A new role takes a few seconds before Lambda may assume it: CreateFunction is tried this many times, this far apart. */
export const ROLE_READY_ATTEMPTS = 8;
export const ROLE_READY_PAUSE_MS = 2_500;
/** An update waits for the function's last update to finish, polling this many times, this far apart. */
const UPDATE_POLLS = 20;
const UPDATE_PAUSE_MS = 1_000;
/** The tick's Query reads at most this many pages (an app per item: hundreds fit in one). */
const MAX_PAGES = 10;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Ticket 3.32 try 2: a role named like an app's server role that is not the one the deployer made for this app. */
export class RoleMismatch extends Error {
  constructor() {
    super("the existing app server role does not carry this app's tag and the workshop boundary");
    this.name = "RoleMismatch";
  }
}

export class AwsAppServers implements AppServers {
  constructor(
    private readonly clients: { logs: LogsSender; iam: IamSender; lambda: LambdaSender; table: TableSender; ssm: SsmSender },
    private readonly tableName: string,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    private readonly random: (size: number) => Buffer = randomBytes,
  ) {}

  /** The registry item's server key hash (consistent), and whether the item exists. */
  private async registry(nickname: string, opts: { abortSignal?: AbortSignal }): Promise<{ exists: boolean; keyHash?: string }> {
    const key = appServerKey(nickname);
    const found = await this.clients.table.send(
      new GetItemCommand({
        TableName: this.tableName,
        Key: { pk: str(key.pk), sk: str(key.sk) },
        ProjectionExpression: "#pk, #serverKeyHash",
        ExpressionAttributeNames: { "#pk": "pk", "#serverKeyHash": "serverKeyHash" },
        ConsistentRead: true,
      }),
      opts,
    );
    if (found.Item === undefined) return { exists: false };
    const keyHash = found.Item["serverKeyHash"]?.S;
    return { exists: true, ...(keyHash === undefined ? {} : { keyHash }) };
  }

  async storedSecrets(nickname: string, signal?: AbortSignal): Promise<{ names: string[]; prints: NamedFingerprint[] }> {
    const names: string[] = [];
    const prints: NamedFingerprint[] = [];
    let startKey: Record<string, AttributeValue> | undefined;
    for (let page = 0; page < 5; page++) {
      const output: QueryCommandOutput = await this.clients.table.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "#pk = :pk AND begins_with(#sk, :prefix)",
          ProjectionExpression: "#sk, #bytes, #window, #salt, #hash",
          ExpressionAttributeNames: { "#pk": "pk", "#sk": "sk", "#bytes": "bytes", "#window": "window", "#salt": "salt", "#hash": "hash" },
          ExpressionAttributeValues: { ":pk": str(appSecretsPk(nickname)), ":prefix": str(APP_SECRET_PREFIX) },
          Select: "SPECIFIC_ATTRIBUTES",
          ConsistentRead: true,
          ...(startKey === undefined ? {} : { ExclusiveStartKey: startKey }),
        }),
        { ...(signal === undefined ? {} : { abortSignal: signal }) },
      );
      for (const item of output.Items ?? []) {
        const sk = item["sk"]?.S;
        if (sk?.startsWith(APP_SECRET_PREFIX) !== true) continue;
        const name = sk.slice(APP_SECRET_PREFIX.length);
        names.push(name);
        const print = readFingerprint(name, {
          bytes: item["bytes"]?.N === undefined ? undefined : Number(item["bytes"].N),
          window: item["window"]?.N === undefined ? undefined : Number(item["window"].N),
          salt: item["salt"]?.S,
          hash: item["hash"]?.S,
        });
        if (print !== undefined) prints.push(print);
      }
      startKey = output.LastEvaluatedKey;
      if (startKey === undefined) break;
    }
    return { names, prints };
  }

  async deploy(nickname: string, code: ServerCode, zip: Uint8Array, secretNames: readonly string[], signal?: AbortSignal): Promise<void> {
    const name = appServerName(nickname);
    const opts = signal === undefined ? {} : { abortSignal: signal };
    // 0. The registry item first (try 2, finding E), so the app is known to have server code before any part of it
    // exists: a deploy that fails after this point leaves an item the next removal acts on. `lastSlot` is kept, so a
    // redeploy never runs a slot twice. The first deploy also makes the server key: SSM first, then its hash (a failure
    // between the two makes a new one next time, overwriting the parameter).
    let keyHash = (await this.registry(nickname, opts)).keyHash;
    if (keyHash === undefined || !SHA256_HEX.test(keyHash)) {
      const serverKey = newAppToken(this.random);
      await this.clients.ssm.send(
        new PutParameterCommand({ Name: appServerKeyParameter(nickname), Value: serverKey, Type: "SecureString", Overwrite: true, Tier: "Standard" }),
        opts,
      );
      keyHash = hashAppToken(serverKey);
    }
    const key = appServerKey(nickname);
    await this.clients.table.send(
      new UpdateItemCommand({
        TableName: this.tableName,
        Key: { pk: str(key.pk), sk: str(key.sk) },
        UpdateExpression: "SET #runtime = :runtime, #schedules = :schedules, #deployedAt = :now, #serverKeyHash = :keyHash",
        ExpressionAttributeNames: { "#runtime": "runtime", "#schedules": "schedules", "#deployedAt": "deployedAt", "#serverKeyHash": "serverKeyHash" },
        ExpressionAttributeValues: {
          ":runtime": str(code.runtime),
          ":schedules": str(JSON.stringify(code.schedules)),
          ":now": str(new Date().toISOString()),
          ":keyHash": str(keyHash),
        },
        ReturnValues: "NONE",
      }),
      opts,
    );
    // 1. Its log group, kept 3 days (the function would otherwise make one kept forever).
    try {
      await this.clients.logs.send(new CreateLogGroupCommand({ logGroupName: name, tags: { ...PROJECT_TAG } }), opts);
    } catch (error) {
      if (!named(error, "ResourceAlreadyExistsException")) throw error;
    }
    await this.clients.logs.send(new PutRetentionPolicyCommand({ logGroupName: name, retentionInDays: SERVER_LOG_RETENTION_DAYS }), opts);
    // 2. Its role: the boundary, the workshop path, the app's tag, and only the app server policy.
    let roleArn: string | undefined;
    try {
      const created = await this.clients.iam.send(
        new CreateRoleCommand({
          RoleName: name,
          Path: IAM_ROLE_PATH,
          PermissionsBoundary: BOUNDARY_POLICY_ARN,
          AssumeRolePolicyDocument: APP_SERVER_TRUST,
          Description: "Runs one workshop app's server code (ticket 3.32)",
          MaxSessionDuration: 3600,
          Tags: [
            { Key: "project", Value: PROJECT_TAG.project },
            { Key: APP_SERVER_APP_TAG, Value: nickname.toLowerCase() },
          ],
        }),
        opts,
      );
      roleArn = created.Role?.Arn;
    } catch (error) {
      if (!named(error, "EntityAlreadyExistsException")) throw error;
      // Try 2 (finding D): a role reused only when it carries this app's tag and the boundary.
      const existing = await this.clients.iam.send(new GetRoleCommand({ RoleName: name }), opts);
      const tag = existing.Role?.Tags?.find((t) => t.Key === APP_SERVER_APP_TAG)?.Value;
      const boundary = existing.Role?.PermissionsBoundary?.PermissionsBoundaryArn;
      if (tag !== nickname.toLowerCase() || boundary !== BOUNDARY_POLICY_ARN || existing.Role?.Path !== IAM_ROLE_PATH) throw new RoleMismatch();
      roleArn = existing.Role?.Arn;
    }
    roleArn ??= `arn:aws:iam::${ACCOUNT}:role${IAM_ROLE_PATH}${name}`;
    await this.clients.iam.send(new AttachRolePolicyCommand({ RoleName: name, PolicyArn: APP_SERVER_POLICY_ARN }), opts);
    // 3. The function.
    const environment = { Variables: { WORKSHOP_APP: nickname.toLowerCase(), WORKSHOP_SECRETS_FOLDER: appSecretFolder(nickname), WORKSHOP_SECRET_NAMES: secretNames.join(",") } };
    const settings = {
      FunctionName: name,
      Role: roleArn,
      Runtime: code.lambdaRuntime as never,
      Handler: code.handler,
      Timeout: SERVER_TIMEOUT_SECONDS,
      MemorySize: SERVER_MEMORY_MB,
      Environment: environment,
      LoggingConfig: { LogGroup: name, LogFormat: "Text" as const },
    };
    let created = false;
    for (let attempt = 1; ; attempt++) {
      try {
        await this.clients.lambda.send(
          new CreateFunctionCommand({ ...settings, Code: { ZipFile: zip }, Architectures: ["arm64"], Publish: false, Tags: { ...PROJECT_TAG } }),
          opts,
        );
        created = true;
        break;
      } catch (error) {
        if (named(error, "ResourceConflictException")) break;
        // A new role is not yet assumable by Lambda for a few seconds.
        if (named(error, "InvalidParameterValueException") && attempt < ROLE_READY_ATTEMPTS) {
          await this.sleep(ROLE_READY_PAUSE_MS);
          continue;
        }
        throw error;
      }
    }
    if (!created) {
      await this.waitForUpdate(name, opts);
      await this.clients.lambda.send(new UpdateFunctionCodeCommand({ FunctionName: name, ZipFile: zip, Publish: false }), opts);
      await this.waitForUpdate(name, opts);
      await this.clients.lambda.send(new UpdateFunctionConfigurationCommand(settings), opts);
      await this.waitForUpdate(name, opts);
    }
    // 4. Two calls at once at most; a scheduled (async) call is never retried.
    await this.clients.lambda.send(new PutFunctionConcurrencyCommand({ FunctionName: name, ReservedConcurrentExecutions: SERVER_RESERVED_CONCURRENCY }), opts);
    await this.clients.lambda.send(new PutFunctionEventInvokeConfigCommand({ FunctionName: name, MaximumRetryAttempts: 0, MaximumEventAgeInSeconds: 900 }), opts);
  }

  private async waitForUpdate(name: string, opts: { abortSignal?: AbortSignal }): Promise<void> {
    for (let poll = 0; poll < UPDATE_POLLS; poll++) {
      const config = await this.clients.lambda.send(new GetFunctionConfigurationCommand({ FunctionName: name }), opts);
      if (config.LastUpdateStatus !== "InProgress" && config.State !== "Pending") return;
      await this.sleep(UPDATE_PAUSE_MS);
    }
    throw Object.assign(new Error("function update still in progress"), { name: "UpdateInProgress" });
  }

  /**
   * Removes an app's server code: the function (tried whatever the registry says, try 2: a deploy that failed before
   * writing the item may still have left one), then the server key and the registry item (deleted last, so a retry
   * finds them). A function already gone is fine. Lambda's AccessDenied is accepted only when the registry has no item:
   * before Franck applies the access stack no function can exist, so apps without server code keep deploying. The role
   * and log group stay (decision "(3.32)"; `participant reset` and the allow-list removal delete them).
   */
  async remove(nickname: string, signal?: AbortSignal): Promise<void> {
    const opts = signal === undefined ? {} : { abortSignal: signal };
    const { exists } = await this.registry(nickname, opts);
    try {
      await this.clients.lambda.send(new DeleteFunctionCommand({ FunctionName: appServerName(nickname) }), opts);
    } catch (error) {
      if (!named(error, "ResourceNotFoundException") && !(named(error, "AccessDeniedException") && !exists)) throw error;
    }
    if (!exists) return;
    try {
      await this.clients.ssm.send(new DeleteParameterCommand({ Name: appServerKeyParameter(nickname) }), opts);
    } catch (error) {
      if (!named(error, "ParameterNotFound")) throw error;
    }
    const key = appServerKey(nickname);
    await this.clients.table.send(new DeleteItemCommand({ TableName: this.tableName, Key: { pk: str(key.pk), sk: str(key.sk) }, ReturnValues: "NONE" }), opts);
  }
}

export class LambdaInvoker implements AppServerInvoker {
  constructor(private readonly lambda: LambdaSender) {}

  call(functionName: string, payload: string): Promise<InvokeResult> {
    return this.invoke(functionName, payload, "RequestResponse");
  }

  start(functionName: string, payload: string): Promise<InvokeResult> {
    return this.invoke(functionName, payload, "Event");
  }

  private async invoke(functionName: string, payload: string, type: "RequestResponse" | "Event"): Promise<InvokeResult> {
    try {
      const out = await this.lambda.send(new InvokeCommand({ FunctionName: functionName, InvocationType: type, Payload: new TextEncoder().encode(payload) }));
      if (out.FunctionError !== undefined) return { kind: "failed" };
      return { kind: "ok", payload: out.Payload === undefined ? "" : new TextDecoder().decode(out.Payload) };
    } catch (error) {
      if (named(error, "ResourceNotFoundException")) return { kind: "missing" };
      if (named(error, "TooManyRequestsException")) return { kind: "busy" };
      if (named(error, "ResourceConflictException", "ResourceNotReadyException", "ServiceException", "EC2ThrottledException", "SubnetIPAddressLimitReachedException")) return { kind: "failed" };
      throw error;
    }
  }
}

export class DynamoServerRegistry implements ServerRegistry {
  constructor(
    private readonly table: TableSender,
    private readonly tableName: string,
  ) {}

  async withSchedules(): Promise<RegisteredServer[]> {
    const found: RegisteredServer[] = [];
    let startKey: Record<string, AttributeValue> | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const output: QueryCommandOutput = await this.table.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "#pk = :pk",
          ProjectionExpression: "#sk, #schedules",
          ExpressionAttributeNames: { "#pk": "pk", "#sk": "sk", "#schedules": "schedules" },
          ExpressionAttributeValues: { ":pk": str(APP_SERVERS_PK) },
          Select: "SPECIFIC_ATTRIBUTES",
          ...(startKey === undefined ? {} : { ExclusiveStartKey: startKey }),
        }),
      );
      for (const item of output.Items ?? []) {
        const nickname = item["sk"]?.S;
        const parsed = parseSchedules(item["schedules"]?.S ?? "[]");
        const schedules: Schedule[] = parsed.ok ? parsed.schedules : [];
        if (nickname !== undefined && schedules.length > 0) found.push({ nickname, schedules });
      }
      startKey = output.LastEvaluatedKey;
      if (startKey === undefined) break;
    }
    return found;
  }

  async claimSlot(nickname: string, slot: number): Promise<boolean> {
    const key = appServerKey(nickname);
    try {
      await this.table.send(
        new UpdateItemCommand({
          TableName: this.tableName,
          Key: { pk: str(key.pk), sk: str(key.sk) },
          UpdateExpression: "SET #lastSlot = :slot",
          ConditionExpression: "attribute_exists(#pk) AND (attribute_not_exists(#lastSlot) OR #lastSlot < :slot)",
          ExpressionAttributeNames: { "#pk": "pk", "#lastSlot": "lastSlot" },
          ExpressionAttributeValues: { ":slot": { N: String(slot) } },
          ReturnValues: "NONE",
        }),
      );
      return true;
    } catch (error) {
      if (named(error, "ConditionalCheckFailedException")) return false;
      throw error;
    }
  }
}
