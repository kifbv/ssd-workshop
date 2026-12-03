import { describe, expect, it } from "vitest";
import { AwsAppServers, DynamoServerRegistry, LambdaInvoker, ROLE_READY_ATTEMPTS, type IamSender, type LambdaSender, type LogsSender, type TableSender } from "./aws.js";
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
  const s = new AwsAppServers(
    { logs: logs.sender as unknown as LogsSender, iam: iam.sender as unknown as IamSender, lambda: lambda.sender as unknown as LambdaSender, table: table.sender as unknown as TableSender },
    "ssd-workshop-data",
    () => Promise.resolve(),
  );
  return { s, logs, iam, lambda, table };
}

describe("AwsAppServers (ticket 3.32 criterion 1: the role reaches only its own app)", () => {
  it("makes the log group (3 days), the role (boundary, path, app tag, only the app server policy) and the function with the approved limits", async () => {
    const { s, logs, iam, lambda, table } = servers(undefined, (command) => (command === "CreateRoleCommand" ? { Role: { Arn: "arn:aws:iam::360206963848:role/ssd-workshop/ssd-workshop-app-server-ada" } } : {}));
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
    expect(table.sent[0]).toMatchObject({ command: "UpdateItemCommand", input: { Key: { pk: { S: "APPSERVERS" }, sk: { S: "ada" } } } });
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
        return {};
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
    expect(existing.iam.sent.map((x) => x.command)).toEqual(["CreateRoleCommand", "AttachRolePolicyCommand"]);
  });

  it("removes the function (gone already is fine) and then the registry item, when the registry has one", async () => {
    const { s, lambda, table } = servers(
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
    expect(table.sent[0]?.input).toMatchObject({ ProjectionExpression: "#pk", ExpressionAttributeNames: { "#pk": "pk" }, Key: { pk: { S: "APPSERVERS" }, sk: { S: "ada" } } });
  });

  it("WHEN an app never had server code THEN a deploy makes no Lambda call (apps keep deploying before the access stack allows Lambda)", async () => {
    const { s, lambda, table } = servers();
    await s.remove("Ada");
    expect(lambda.sent).toEqual([]);
    expect(table.sent.map((x) => x.command)).toEqual(["GetItemCommand"]);
  });

  it("reads secrets' names and fingerprints only (projected), never a date or a value", async () => {
    const table = recorder(() => ({ Items: [{ sk: { S: "SECRET#WEATHER_KEY" } }] }));
    const s = new AwsAppServers({ logs: {} as LogsSender, iam: {} as IamSender, lambda: {} as LambdaSender, table: table.sender as unknown as TableSender }, "t");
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
