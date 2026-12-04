import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { LambdaClient } from "@aws-sdk/client-lambda";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { DynamoServerRegistry, LambdaInvoker } from "../app-server/aws.js";
import { CostGate, pauseBeforeCostRetry } from "../app-cost/meter.js";
import { DynamoAppCostStore } from "../app-cost/store.js";
import { serverCodeOn } from "../app-server/router.js";
import { processTick, type TickDeps, type TickLogEntry } from "../app-server/ticks.js";
import { clientSettings } from "../aws.js";
import { REGION, TABLE_NAME } from "../settings.js";
import { readSettings } from "../workshop/store.js";

/**
 * Ticket 3.32: the schedule tick, one SQS record (from EventBridge Scheduler, every 15 minutes) per invocation. Rules in
 * ../app-server/ticks.ts. Never throws: a lost tick is followed by the next one.
 */
export interface TickEvent {
  Records?: { body?: string }[];
}

export function logEntry(entry: TickLogEntry): void {
  console.log(JSON.stringify(entry));
}

export function createHandler(deps: TickDeps): (event: TickEvent) => Promise<void> {
  return async (event) => {
    for (const record of event.Records ?? []) await processTick(record.body, deps);
  };
}

let live: ((event: TickEvent) => Promise<void>) | undefined;

export async function handler(event: TickEvent): Promise<void> {
  live ??= ((table) => createHandler({
    registry: new DynamoServerRegistry(table, TABLE_NAME),
    invoker: new LambdaInvoker(new LambdaClient({ region: REGION, maxAttempts: 2, requestHandler: new NodeHttpHandler({ connectionTimeout: 1000, requestTimeout: 3000 }) })),
    // Ticket 3.33: the app's and all apps' daily running-cost caps (a failed give-back is logged by name).
    gate: new CostGate(new DynamoAppCostStore(table, TABLE_NAME), () => new Date(), () => pauseBeforeCostRetry(), (error) => logEntry({ event: "app-schedules", outcome: "error", error: `settle:${error}` })),
    // Ticket 3.32 try 2: the admin's switch, read once per tick.
    switchedOn: async () => serverCodeOn(await readSettings(table, TABLE_NAME)),
    now: () => new Date(),
    log: logEntry,
  }))(new DynamoDBClient(clientSettings()));
  return live(event);
}
