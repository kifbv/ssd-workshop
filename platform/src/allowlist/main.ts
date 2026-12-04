// `npm run -s allowlist -- import <file.csv> | list | remove <email> [--yes]`: loads, counts (ticket 1.3) and
// removes (ticket 3.1) allow-list entries.
// Franck runs it from his own machine with his own AWS credentials (default credential chain).
// The flow lives in ./command.ts and the rules in ./logic.ts; this file only wires in the real world.
import { Agent, type AgentOptions } from "node:https";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { SSMClient } from "@aws-sdk/client-ssm";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { IAMClient } from "@aws-sdk/client-iam";
import { LambdaClient } from "@aws-sdk/client-lambda";
import { ssmAppSecrets } from "../participant/app-secrets.js";
import { awsAppServerParts, deleteAppSecretsAndServer } from "../participant/app-server.js";
import { DynamoParticipantResetStore } from "../participant/store.js";
import { proxyFromEnv } from "../smoke/logic.js";
import { findRepoRoot, runAllowlist } from "./command.js";
import { REGION, TABLE_NAME } from "./logic.js";
import { DynamoAllowListStore } from "./store.js";

// The AWS SDK ignores HTTPS_PROXY / https_proxy: route through it where one is set (see .claude/rules/platform.md).
const clientConfig = {
  region: REGION,
  ...(proxyFromEnv(process.env) !== undefined && {
    requestHandler: new NodeHttpHandler({ httpsAgent: new Agent({ proxyEnv: process.env } as AgentOptions) }),
  }),
};

runAllowlist(process.argv.slice(2), {
  repoRoot: findRepoRoot(dirname(fileURLToPath(import.meta.url))),
  createStore: () => {
    const dynamo = new DynamoDBClient(clientConfig);
    // Ticket 3.31: removing a person deletes their app's secrets with the code `participant reset` runs; ticket 3.32 try 2:
    // and its server code (function, registry item, role, log group).
    const appSecrets = (nickname: string) =>
      deleteAppSecretsAndServer(
        nickname,
        ssmAppSecrets(new SSMClient(clientConfig)),
        new DynamoParticipantResetStore(dynamo, TABLE_NAME),
        awsAppServerParts({ lambda: new LambdaClient(clientConfig), table: dynamo, iam: new IAMClient(clientConfig), logs: new CloudWatchLogsClient(clientConfig) }, TABLE_NAME),
      );
    return new DynamoAllowListStore(dynamo, TABLE_NAME, undefined, undefined, appSecrets);
  },
  out: (line) => console.log(line),
  err: (line) => console.error(line),
}).then((code) => {
  process.exitCode = code;
});
