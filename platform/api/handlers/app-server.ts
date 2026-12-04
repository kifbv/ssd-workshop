import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { LambdaClient } from "@aws-sdk/client-lambda";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { LambdaInvoker } from "../app-server/aws.js";
import { CostGate, pauseBeforeCostRetry } from "../app-cost/meter.js";
import { DynamoAppCostStore } from "../app-cost/store.js";
import { handleServerRequest, serverCodeOn, type ServerDeps, type ServerEvent, type ServerLogEntry } from "../app-server/router.js";
import { DynamoAppTokenStore } from "../app-token/store.js";
import { clientSettings } from "../aws.js";
import type { HttpResponse } from "../http.js";
import { REGION, TABLE_NAME } from "../settings.js";
import { readSettings } from "../workshop/store.js";

/**
 * Ticket 3.32: `/api/apps/{nickname}/server[/...]`, the page's way to its app's server code. Rules in ../app-server/router.ts.
 */

/** One JSON line per request: method, outcome, status, duration (never the app, path, body, answer or token). */
export function logEntry(entry: ServerLogEntry): void {
  console.log(JSON.stringify(entry));
}

export function createHandler(deps: ServerDeps): (event: ServerEvent) => Promise<HttpResponse> {
  return (event) => handleServerRequest(event, deps);
}

let live: ((event: ServerEvent) => Promise<HttpResponse>) | undefined;

export async function handler(event: ServerEvent): Promise<HttpResponse> {
  live ??= ((table) => createHandler({
    // One attempt: the app's code may not be safe to run twice; 12 s covers its 10 s.
    invoker: new LambdaInvoker(new LambdaClient({ region: REGION, maxAttempts: 1, requestHandler: new NodeHttpHandler({ connectionTimeout: 1000, requestTimeout: 12_000 }) })),
    tokens: new DynamoAppTokenStore(table, TABLE_NAME),
    // Ticket 3.33: the app's and all apps' daily running-cost caps (a failed settlement is logged by name).
    gate: new CostGate(new DynamoAppCostStore(table, TABLE_NAME), () => new Date(), () => pauseBeforeCostRetry(), (error) => logEntry({ event: "app-server", method: "other", outcome: "error", status: 0, durationMs: 0, error: `settle:${error}` })),
    // Ticket 3.32 try 2: the admin's switch, read at every call (a consistent, projected read of SETTINGS).
    switchedOn: async () => serverCodeOn(await readSettings(table, TABLE_NAME)),
    now: () => new Date(),
    log: logEntry,
  }))(new DynamoDBClient(clientSettings()));
  return live(event);
}
