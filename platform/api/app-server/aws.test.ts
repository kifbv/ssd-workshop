import { describe, expect, it } from "vitest";
import { hashAppToken, newAppToken } from "../app-token/token.js";
import { AwsAppServers, DynamoServerRegistry, LambdaInvoker, RoleMismatch, ROLE_READY_ATTEMPTS, type IamSender, type LambdaSender, type LogsSender, type SsmSender, type TableSender } from "./aws.js";
import { readServerCode, serverZip } from "./package.js";

type Sent = { command: string; input: Record<string, unknown> };
function recorder(answer: (command: string, input: Record<string, unknown>) => unknown = () => ({})) {
  const sent: Sent[] = [];
  const sender = {
    send: (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const name = command.constructor.name;
      sent.push({ command: name, input: command.input });
      try {
        return Promise.resolve(answer(name, command.input));
      } catch (error) {
        return Promise.reject(error as Error);
      }
    },
  };
  return { sent, sender };
}
const failure = (name: string) => Object.assign(new Error(name), { name });

const read = readServerCode([{ path: "server/index.mjs", kind: "file", bytes: new TextEncoder().encode("export const handle = () => ({});") }, { path: "server/schedules.json", kind: "file", bytes: new TextEncoder().encode('[{"name":"r","every":30}]') }]);
if (read.kind !== "ok") throw new Error("fixture");
const CODE = read.code;

function servers(lambdaAnswer?: (command: string, input: Record<string, unknown>) => unknown, iamAnswer?: (command: string) => unknown, tableAnswer?: (command: string) => unknown) {
  const logs = recorder();
  const iam = recorder(iamAnswer);
  const lambda = recorder(lambdaAnswer);
  const table = recorder(tableAnswer);
  const ssm = recorder();
  const s = new AwsAppServers(
    {
      logs: logs.sender as unknown as LogsSender,
      iam: iam.sender as unknown as IamSender,
      lambda: lambda.sender as unknown as LambdaSender,
      table: table.sender as unknown as TableSender,
      ssm: ssm.sender as unknown as SsmSender,
    },
    "ssd-workshop-data",
    () => Promise.resolve(),
    (size) => Buffer.alloc(size, 5),
  );
  return { s, logs, iam, lambda, table, ssm };
}

describe("AwsAppServers (ticket 3.32 criterion 1: the role reaches only its own app)", () => {
  it("makes the log group (3 days), the role (boundary, path, app tag, only the app server policy) and the function with the approved limits", async () => {
    const { s, logs, iam, lambda, table, ssm } = servers(undefined, (command) => (command === "CreateRoleCommand" ? { Role: { Arn: "arn:aws:iam::360206963848:role/ssd-workshop/ssd-workshop-app-server-ada" } } : {}));
    await s.deploy("Ada", CODE, serverZip(CODE), ["WEATHER_KEY"]);
    expect(logs.sent).toEqual([
      { command: "CreateLogGroupCommand", input: { logGroupName: "ssd-workshop-app-server-ada", tags: { project: "ssd-workshop" } } },
      { command: "PutRetentionPolicyCommand", input: { logGroupName: "ssd-workshop-app-server-ada", retentionInDays: 3 } },
    ]);
    expect(iam.sent[0]).toMatchObject({
      command: "CreateRoleCommand",
      input: {
        RoleName: "ssd-workshop-app-server-ada",
        Path: "/ssd-workshop/",
        PermissionsBoundary: "arn:aws:iam::360206963848:policy/ssd-workshop-boundary",
        Tags: [
          { Key: "project", Value: "ssd-workshop" },
          { Key: "ssd-workshop-app", Value: "ada" },
        ],
      },
    });
    expect(JSON.parse(String(iam.sent[0]?.input["AssumeRolePolicyDocument"]))).toEqual({
      Version: "2012-10-17",
      Statement: [{ Effect: "Allow", Principal: { Service: "lambda.amazonaws.com" }, Action: "sts:AssumeRole" }],
    });
    expect(iam.sent.slice(1)).toEqual([{ command: "AttachRolePolicyCommand", input: { RoleName: "ssd-workshop-app-server-ada", PolicyArn: "arn:aws:iam::360206963848:policy/ssd-workshop-app-server" } }]);
    expect(lambda.sent.map((x) => x.command)).toEqual(["CreateFunctionCommand", "PutFunctionConcurrencyCommand", "PutFunctionEventInvokeConfigCommand"]);
    expect(lambda.sent[0]?.input).toMatchObject({
      FunctionName: "ssd-workshop-app-server-ada",
      Role: "arn:aws:iam::360206963848:role/ssd-workshop/ssd-workshop-app-server-ada",
      Runtime: "nodejs22.x",
      Handler: "workshop-server.handler",
      Timeout: 10,
      MemorySize: 256,
      Architectures: ["arm64"],
      LoggingConfig: { LogGroup: "ssd-workshop-app-server-ada", LogFormat: "Text" },
      Environment: { Variables: { WORKSHOP_APP: "ada", WORKSHOP_SECRETS_FOLDER: "/ssd-workshop/apps/ada", WORKSHOP_SECRET_NAMES: "WEATHER_KEY" } },
      Tags: { project: "ssd-workshop" },
    });
    expect(lambda.sent[1]?.input).toEqual({ FunctionName: "ssd-workshop-app-server-ada", ReservedConcurrentExecutions: 2 });
    expect(lambda.sent[2]?.input).toEqual({ FunctionName: "ssd-workshop-app-server-ada", MaximumRetryAttempts: 0, MaximumEventAgeInSeconds: 900 });
    // Try 2: the registry item (with the new server key's hash) is written before anything else is made.
    expect(table.sent.map((x) => x.command)).toEqual(["GetItemCommand", "UpdateItemCommand"]);
    expect(table.sent[1]).toMatchObject({ command: "UpdateItemCommand", input: { Key: { pk: { S: "APPSERVERS" }, sk: { S: "ada" } } } });
    const serverKey = newAppToken(() => Buffer.alloc(32, 5));
    expect(ssm.sent).toEqual([
      { command: "PutParameterCommand", input: { Name: "/ssd-workshop/apps/ada/workshop-server", Value: serverKey, Type: "SecureString", Overwrite: true, Tier: "Standard" } },
    ]);
    expect((table.sent[1]?.input["ExpressionAttributeValues"] as Record<string, { S: string }>)[":keyHash"]).toEqual({ S: hashAppToken(serverKey) });
    // The key's value goes to SSM only: never to the table, the role, the function or its environment.
    for (const sent of [...table.sent, ...iam.sent, ...lambda.sent, ...logs.sent]) expect(JSON.stringify(sent.input), sent.command).not.toContain(serverKey);
  });

  it("keeps the server key of an app that has one (no new parameter), and writes the registry first", async () => {
    const stored = hashAppToken(newAppToken(() => Buffer.alloc(32, 8)));
    const { s, ssm, table } = servers(undefined, undefined, (command) => (command === "GetItemCommand" ? { Item: { pk: { S: "APPSERVERS" }, serverKeyHash: { S: stored } } } : {}));
    await s.deploy("ada", CODE, serverZip(CODE), []);
    expect(ssm.sent).toEqual([]);
    expect((table.sent[1]?.input["ExpressionAttributeValues"] as Record<string, { S: string }>)[":keyHash"]).toEqual({ S: stored });
  });

  it("WHEN a deploy fails after the registry write THEN the item is there, so the next removal deletes the function", async () => {
    const { s, table } = servers((command) => {
      if (command === "CreateFunctionCommand") throw failure("ServiceException");
      return {};
    });
    await expect(s.deploy("ada", CODE, serverZip(CODE), [])).rejects.toThrow();
    expect(table.sent.map((x) => x.command)).toEqual(["GetItemCommand", "UpdateItemCommand"]);
  });

  it("WHEN the role already exists THEN it is reused only with this app's tag, the boundary and the workshop path (finding D)", async () => {
    const role = (tag: string, boundary = "arn:aws:iam::360206963848:policy/ssd-workshop-boundary", path = "/ssd-workshop/") => ({
      Role: { Arn: `arn:aws:iam::360206963848:role${path}ssd-workshop-app-server-ada`, Path: path, Tags: [{ Key: "project", Value: "ssd-workshop" }, { Key: "ssd-workshop-app", Value: tag }], PermissionsBoundary: { PermissionsBoundaryArn: boundary } },
    });
    const withRole = (answer: unknown) =>
      servers(undefined, (command) => {
        if (command === "CreateRoleCommand") throw failure("EntityAlreadyExistsException");
        return command === "GetRoleCommand" ? answer : {};
      });
    const good = withRole(role("ada"));
    await good.s.deploy("Ada", CODE, serverZip(CODE), []);
    expect(good.iam.sent.map((x) => x.command)).toEqual(["CreateRoleCommand", "GetRoleCommand", "AttachRolePolicyCommand"]);
    for (const bad of [role("bob"), role("ada", "arn:aws:iam::360206963848:policy/other"), role("ada", undefined, "/"), { Role: { Arn: "x" } }]) {
      const b = withRole(bad);
      await expect(b.s.deploy("ada", CODE, serverZip(CODE), [])).rejects.toBeInstanceOf(RoleMismatch);
      expect(b.iam.sent.map((x) => x.command)).toEqual(["CreateRoleCommand", "GetRoleCommand"]);
      expect(b.lambda.sent).toEqual([]);
    }
  });

  it("waits for a new role (Lambda cannot assume it at once), and updates an existing function instead of making it", async () => {
    let tries = 0;
    const fresh = servers((command) => {
      if (command === "CreateFunctionCommand" && ++tries < 3) throw failure("InvalidParameterValueException");
      return {};
    });
    await fresh.s.deploy("ada", CODE, serverZip(CODE), []);
    expect(fresh.lambda.sent.filter((x) => x.command === "CreateFunctionCommand")).toHaveLength(3);

    const never = servers((command) => {
      if (command === "CreateFunctionCommand") throw failure("InvalidParameterValueException");
      return {};
    });
    await expect(never.s.deploy("ada", CODE, serverZip(CODE), [])).rejects.toThrow();
    expect(never.lambda.sent.filter((x) => x.command === "CreateFunctionCommand")).toHaveLength(ROLE_READY_ATTEMPTS);

    const existing = servers(
      (command) => {
        if (command === "CreateFunctionCommand") throw failure("ResourceConflictException");
        return { LastUpdateStatus: "Successful", State: "Active" };
      },
      (command) => {
        if (command === "CreateRoleCommand") throw failure("EntityAlreadyExistsException");
        return command === "GetRoleCommand" ? { Role: { Arn: "arn:aws:iam::360206963848:role/ssd-workshop/ssd-workshop-app-server-ada", Path: "/ssd-workshop/", Tags: [{ Key: "ssd-workshop-app", Value: "ada" }], PermissionsBoundary: { PermissionsBoundaryArn: "arn:aws:iam::360206963848:policy/ssd-workshop-boundary" } } } : {};
      },
    );
    await existing.s.deploy("ada", CODE, serverZip(CODE), []);
    expect(existing.lambda.sent.map((x) => x.command)).toEqual([
      "CreateFunctionCommand",
      "GetFunctionConfigurationCommand",
      "UpdateFunctionCodeCommand",
      "GetFunctionConfigurationCommand",
      "UpdateFunctionConfigurationCommand",
      "GetFunctionConfigurationCommand",
      "PutFunctionConcurrencyCommand",
      "PutFunctionEventInvokeConfigCommand",
    ]);
    expect(existing.iam.sent.map((x) => x.command)).toEqual(["CreateRoleCommand", "GetRoleCommand", "AttachRolePolicyCommand"]);
  });

  it("removes the function (gone already is fine), then the server key and the registry item, when the registry has one", async () => {
    const { s, lambda, table, ssm } = servers(
      (command) => {
        if (command === "DeleteFunctionCommand") throw failure("ResourceNotFoundException");
        return {};
      },
      undefined,
      (command) => (command === "GetItemCommand" ? { Item: { pk: { S: "APPSERVERS" } } } : {}),
    );
    await s.remove("Ada");
    expect(lambda.sent).toEqual([{ command: "DeleteFunctionCommand", input: { FunctionName: "ssd-workshop-app-server-ada" } }]);
    expect(table.sent.map((x) => x.command)).toEqual(["GetItemCommand", "DeleteItemCommand"]);
    expect(table.sent[0]?.input).toMatchObject({ ProjectionExpression: "#pk, #serverKeyHash", Key: { pk: { S: "APPSERVERS" }, sk: { S: "ada" } } });
    expect(ssm.sent).toEqual([{ command: "DeleteParameterCommand", input: { Name: "/ssd-workshop/apps/ada/workshop-server" } }]);
  });

  it("WHEN the registry has no item THEN DeleteFunction is still tried (an orphan from a failed deploy goes), and Lambda's refusal before the access stack is fine (finding E)", async () => {
    const orphan = servers();
    await orphan.s.remove("Ada");
    expect(orphan.lambda.sent).toEqual([{ command: "DeleteFunctionCommand", input: { FunctionName: "ssd-workshop-app-server-ada" } }]);
    expect(orphan.table.sent.map((x) => x.command)).toEqual(["GetItemCommand"]);
    expect(orphan.ssm.sent).toEqual([]);
    for (const name of ["ResourceNotFoundException", "AccessDeniedException"]) {
      const { s } = servers((command) => {
        if (command === "DeleteFunctionCommand") throw failure(name);
        return {};
      });
      await expect(s.remove("Ada"), name).resolves.toBeUndefined();
    }
    // With a registry item, a refusal is a real failure (the deploy is retried).
    const known = servers(
      (command) => {
        if (command === "DeleteFunctionCommand") throw failure("AccessDeniedException");
        return {};
      },
      undefined,
      (command) => (command === "GetItemCommand" ? { Item: { pk: { S: "APPSERVERS" } } } : {}),
    );
    await expect(known.s.remove("Ada")).rejects.toThrow();
  });

  it("reads secrets' names and fingerprints only (projected), never a date or a value", async () => {
    const table = recorder(() => ({ Items: [{ sk: { S: "SECRET#WEATHER_KEY" } }] }));
    const s = new AwsAppServers({ logs: {} as LogsSender, iam: {} as IamSender, lambda: {} as LambdaSender, table: table.sender as unknown as TableSender, ssm: {} as SsmSender }, "t");
    expect(await s.storedSecrets("Ada")).toEqual({ names: ["WEATHER_KEY"], prints: [] });
    expect(table.sent[0]?.input).toMatchObject({ ProjectionExpression: "#sk, #bytes, #window, #salt, #hash", Select: "SPECIFIC_ATTRIBUTES" });
  });
});

describe("LambdaInvoker and the registry", () => {
  it("maps Lambda's answers", async () => {
    const answers: Record<string, unknown> = {};
    const lambda = recorder((_, input) => {
      const name = String(input["FunctionName"]);
      if (name.endsWith("missing")) throw failure("ResourceNotFoundException");
      if (name.endsWith("busy")) throw failure("TooManyRequestsException");
      if (name.endsWith("crash")) return { FunctionError: "Unhandled", Payload: new TextEncoder().encode("{}") };
      return answers[name] ?? { Payload: new TextEncoder().encode('{"status":200}') };
    });
    const invoker = new LambdaInvoker(lambda.sender as unknown as LambdaSender);
    expect(await invoker.call("x-missing", "{}")).toEqual({ kind: "missing" });
    expect(await invoker.call("x-busy", "{}")).toEqual({ kind: "busy" });
    expect(await invoker.call("x-crash", "{}")).toEqual({ kind: "failed" });
    expect(await invoker.call("x-ok", "{}")).toEqual({ kind: "ok", payload: '{"status":200}' });
    await invoker.start("x-ok", "{}");
    expect(lambda.sent.at(-1)?.input).toMatchObject({ InvocationType: "Event" });
  });

  it("claims a slot only forward, and lists only apps with valid schedules", async () => {
    const table = recorder((command) => {
      if (command === "UpdateItemCommand") throw failure("ConditionalCheckFailedException");
      return { Items: [{ sk: { S: "ada" }, schedules: { S: '[{"name":"r","every":15}]' } }, { sk: { S: "bob" }, schedules: { S: '[{"name":"r","every":1}]' } }] };
    });
    const registry = new DynamoServerRegistry(table.sender as unknown as TableSender, "t");
    expect(await registry.withSchedules()).toEqual([{ nickname: "ada", schedules: [{ name: "r", every: 15 }] }]);
    expect(await registry.claimSlot("ada", 5)).toBe(false);
    expect(table.sent.at(-1)?.input).toMatchObject({ ConditionExpression: "attribute_exists(#pk) AND (attribute_not_exists(#lastSlot) OR #lastSlot < :slot)" });
  });
});
