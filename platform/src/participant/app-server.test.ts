// Ticket 3.32 try 2 (finding E): the shared deletion of an app's server code, against stand-ins for the AWS clients.
import { describe, expect, it } from "vitest";
import type { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import type { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import type { IAMClient } from "@aws-sdk/client-iam";
import type { LambdaClient } from "@aws-sdk/client-lambda";
import type { SSMClient } from "@aws-sdk/client-ssm";
import { ssmAppSecrets } from "./app-secrets.js";
import { awsAppServerParts, deleteAppServer, describeAppServer } from "./app-server.js";

type Sent = { command: string; input: Record<string, unknown> };
function stub(answer: (command: string, input: Record<string, unknown>) => unknown = () => ({})) {
  const sent: Sent[] = [];
  return {
    sent,
    client: {
      send: (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
        sent.push({ command: command.constructor.name, input: command.input });
        try {
          return Promise.resolve(answer(command.constructor.name, command.input));
        } catch (error) {
          return Promise.reject(error as Error);
        }
      },
    },
  };
}
const failure = (name: string) => Object.assign(new Error(name), { name });

describe("deleting an app's server code (ticket 3.32 try 2, finding E)", () => {
  it("WHEN everything exists THEN the function, the registry item, the role (policy detached first) and the log group go, in that order", async () => {
    const lambda = stub();
    const table = stub((command) =>
      command === "QueryCommand" ? { Items: [{ pk: { S: "APPEMAIL#ada" }, sk: { S: "STOP" } }, { pk: { S: "APPEMAIL#ada" }, sk: { S: "DAY#2026-12-04" } }] } : { Attributes: { pk: { S: "APPSERVERS" } } },
    );
    const iam = stub((command) => (command === "ListAttachedRolePoliciesCommand" ? { AttachedPolicies: [{ PolicyArn: "arn:aws:iam::360206963848:policy/ssd-workshop-app-server" }] } : {}));
    const logs = stub();
    const parts = awsAppServerParts(
      { lambda: lambda.client as unknown as LambdaClient, table: table.client as unknown as DynamoDBClient, iam: iam.client as unknown as IAMClient, logs: logs.client as unknown as CloudWatchLogsClient },
      "ssd-workshop-data",
    );
    const deleted = await deleteAppServer("Ada", parts);
    expect(deleted).toEqual({ function: true, registry: true, role: true, logGroup: true, emailItems: 2 });
    expect(describeAppServer(deleted)).toBe("its server code (function, registry item, role, log group, 2 email items)");
    expect(lambda.sent).toEqual([{ command: "DeleteFunctionCommand", input: { FunctionName: "ssd-workshop-app-server-ada" } }]);
    expect(table.sent[0]).toMatchObject({ command: "DeleteItemCommand", input: { Key: { pk: { S: "APPSERVERS" }, sk: { S: "ada" } } } });
    expect(iam.sent).toEqual([
      { command: "ListAttachedRolePoliciesCommand", input: { RoleName: "ssd-workshop-app-server-ada" } },
      { command: "DetachRolePolicyCommand", input: { RoleName: "ssd-workshop-app-server-ada", PolicyArn: "arn:aws:iam::360206963848:policy/ssd-workshop-app-server" } },
      { command: "DeleteRoleCommand", input: { RoleName: "ssd-workshop-app-server-ada" } },
    ]);
    expect(logs.sent).toEqual([{ command: "DeleteLogGroupCommand", input: { logGroupName: "ssd-workshop-app-server-ada" } }]);
  });

  it("ticket 3.34 try 2: WHEN the app has email items THEN every APPEMAIL#<nick> item (STOP and the day counters) is deleted, through every page, and no other app's", async () => {
    let page = 0;
    const table = stub((command) => {
      if (command !== "QueryCommand") return {};
      page += 1;
      return page === 1
        ? { Items: [{ pk: { S: "APPEMAIL#ada" }, sk: { S: "DAY#2026-12-03" } }], LastEvaluatedKey: { pk: { S: "APPEMAIL#ada" }, sk: { S: "DAY#2026-12-03" } } }
        : { Items: [{ pk: { S: "APPEMAIL#ada" }, sk: { S: "STOP" } }] };
    });
    const parts = awsAppServerParts({ lambda: stub().client as unknown as LambdaClient, table: table.client as unknown as DynamoDBClient, iam: stub().client as unknown as IAMClient, logs: stub().client as unknown as CloudWatchLogsClient }, "t");
    expect(await parts.deleteAppEmails("Ada")).toBe(2);
    const queries = table.sent.filter((c) => c.command === "QueryCommand");
    expect(queries).toHaveLength(2);
    expect(queries[0]?.input).toMatchObject({ TableName: "t", KeyConditionExpression: "#pk = :pk", ExpressionAttributeValues: { ":pk": { S: "APPEMAIL#ada" } }, ProjectionExpression: "#pk, #sk" });
    expect(queries[1]?.input["ExclusiveStartKey"]).toEqual({ pk: { S: "APPEMAIL#ada" }, sk: { S: "DAY#2026-12-03" } });
    expect(table.sent.filter((c) => c.command === "DeleteItemCommand").map((c) => c.input["Key"])).toEqual([
      { pk: { S: "APPEMAIL#ada" }, sk: { S: "DAY#2026-12-03" } },
      { pk: { S: "APPEMAIL#ada" }, sk: { S: "STOP" } },
    ]);
  });

  it("WHEN parts are already gone THEN it finishes and says no server code; another error stops it", async () => {
    const gone = (name: string) => stub(() => {
      throw failure(name);
    });
    const parts = awsAppServerParts(
      {
        lambda: gone("ResourceNotFoundException").client as unknown as LambdaClient,
        table: stub(() => ({})).client as unknown as DynamoDBClient,
        iam: gone("NoSuchEntityException").client as unknown as IAMClient,
        logs: gone("ResourceNotFoundException").client as unknown as CloudWatchLogsClient,
      },
      "t",
    );
    const deleted = await deleteAppServer("ada", parts);
    expect(describeAppServer(deleted)).toBe("no server code");
    const broken = awsAppServerParts(
      { lambda: gone("AccessDeniedException").client as unknown as LambdaClient, table: stub().client as unknown as DynamoDBClient, iam: stub().client as unknown as IAMClient, logs: stub().client as unknown as CloudWatchLogsClient },
      "t",
    );
    await expect(deleteAppServer("ada", broken)).rejects.toThrow("AccessDeniedException");
  });

  it("deletes the app's server key with its secrets (its name is not a secret name), and never counts it as a secret", async () => {
    const ssm = stub((command) => (command === "DescribeParametersCommand" ? { Parameters: [{ Name: "/ssd-workshop/apps/ada/WEATHER_KEY" }, { Name: "/ssd-workshop/apps/ada/workshop-server" }] } : {}));
    const values = ssmAppSecrets(ssm.client as unknown as SSMClient);
    const names = await values.list("Ada");
    expect(names).toEqual(["WEATHER_KEY", "workshop-server"]);
    await values.remove("Ada", names);
    expect(ssm.sent.at(-1)).toEqual({ command: "DeleteParametersCommand", input: { Names: ["/ssd-workshop/apps/ada/WEATHER_KEY", "/ssd-workshop/apps/ada/workshop-server"] } });
    const { deleteAppSecrets } = await import("./app-secrets.js");
    const count = await deleteAppSecrets("Ada", values, { listAppSecrets: () => Promise.resolve(["SECRET#WEATHER_KEY"]), deleteAppSecrets: () => Promise.resolve() });
    expect([...count]).toEqual(["WEATHER_KEY"]);
  });
});
