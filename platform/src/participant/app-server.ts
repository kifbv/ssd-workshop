// Ticket 3.32 try 2 (finding E): deleting an app's server code, shared by `npm run participant -- reset` and
// `npm run -s allowlist -- remove`, with Franck's own AWS credentials: the function, the registry item (which holds the
// server key's hash, so the key stops at once), the role (its one policy detached first) and the log group, all named
// `ssd-workshop-app-server-<lower-cased nickname>`. The server key's SSM parameter lives in the app's secrets folder and
// goes with `deleteAppSecrets`. Each part already gone is fine, so a run that stopped part way finishes on the next run.
import { DeleteLogGroupCommand, type CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { DeleteItemCommand, type DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteRoleCommand, DetachRolePolicyCommand, ListAttachedRolePoliciesCommand, type IAMClient } from "@aws-sdk/client-iam";
import { DeleteFunctionCommand, type LambdaClient } from "@aws-sdk/client-lambda";
import { appServerName } from "../../api/app-server/limits.js";
import { appServerKey } from "../../api/keys.js";
import { deleteAppSecrets, type AppSecretDates, type AppSecretValues } from "./app-secrets.js";

/** The parts of an app's server code; each answers whether it was there. */
export interface AppServerParts {
  deleteFunction(name: string): Promise<boolean>;
  deleteRegistry(nickname: string): Promise<boolean>;
  /** Detaches every managed policy, then deletes the role. */
  deleteRole(name: string): Promise<boolean>;
  deleteLogGroup(name: string): Promise<boolean>;
}

/** What was deleted (each false when it was already gone). */
export interface AppServerDeleted {
  function: boolean;
  registry: boolean;
  role: boolean;
  logGroup: boolean;
}

/**
 * Deletes the app's server code. Order: the function first (the router then answers "no server code" and no schedule
 * can start it), the registry item (schedules stop, the server key is refused), then the role and the log group.
 */
export async function deleteAppServer(nickname: string, parts: AppServerParts): Promise<AppServerDeleted> {
  const name = appServerName(nickname);
  const fn = await parts.deleteFunction(name);
  const registry = await parts.deleteRegistry(nickname);
  const role = await parts.deleteRole(name);
  const logGroup = await parts.deleteLogGroup(name);
  return { function: fn, registry, role, logGroup };
}

/** "its server code (function, role and log group)" or "no server code", for the command's report. */
export function describeAppServer(deleted: AppServerDeleted): string {
  const parts = [deleted.function && "function", deleted.registry && "registry item", deleted.role && "role", deleted.logGroup && "log group"].filter((p): p is string => typeof p === "string");
  return parts.length === 0 ? "no server code" : `its server code (${parts.join(", ")})`;
}

const gone = (error: unknown, ...names: string[]): boolean => error instanceof Error && names.includes(error.name);

/** The real AWS side (Franck's credentials). */
export function awsAppServerParts(clients: { lambda: LambdaClient; table: DynamoDBClient; iam: IAMClient; logs: CloudWatchLogsClient }, tableName: string): AppServerParts {
  return {
    deleteFunction: async (name) => {
      try {
        await clients.lambda.send(new DeleteFunctionCommand({ FunctionName: name }));
        return true;
      } catch (error) {
        if (gone(error, "ResourceNotFoundException")) return false;
        throw error;
      }
    },
    deleteRegistry: async (nickname) => {
      const key = appServerKey(nickname);
      const out = await clients.table.send(new DeleteItemCommand({ TableName: tableName, Key: { pk: { S: key.pk }, sk: { S: key.sk } }, ReturnValues: "ALL_OLD" }));
      return out.Attributes !== undefined;
    },
    deleteRole: async (name) => {
      try {
        const attached = await clients.iam.send(new ListAttachedRolePoliciesCommand({ RoleName: name }));
        for (const policy of attached.AttachedPolicies ?? []) {
          if (policy.PolicyArn !== undefined) await clients.iam.send(new DetachRolePolicyCommand({ RoleName: name, PolicyArn: policy.PolicyArn }));
        }
        await clients.iam.send(new DeleteRoleCommand({ RoleName: name }));
        return true;
      } catch (error) {
        if (gone(error, "NoSuchEntityException", "NoSuchEntity")) return false;
        throw error;
      }
    },
    deleteLogGroup: async (name) => {
      try {
        await clients.logs.send(new DeleteLogGroupCommand({ logGroupName: name }));
        return true;
      } catch (error) {
        if (gone(error, "ResourceNotFoundException")) return false;
        throw error;
      }
    },
  };
}

/**
 * Ticket 3.32 try 2: what `allowlist remove` runs for a removed person's app (through DynamoAllowListStore's cleanup
 * callback): its secrets, as `participant reset` deletes them, then its server code. Answers the number of secrets.
 */
export async function deleteAppSecretsAndServer(nickname: string, values: AppSecretValues, dates: AppSecretDates, server: AppServerParts): Promise<number> {
  const secrets = (await deleteAppSecrets(nickname, values, dates)).size;
  await deleteAppServer(nickname, server);
  return secrets;
}
