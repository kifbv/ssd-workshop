import { setTimeout as delay } from "node:timers/promises";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { SESv2Client } from "@aws-sdk/client-sesv2";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { handleEmailRequest, type AppEmailDeps, type EmailLogEntry } from "../app-email/email.js";
import { DynamoAppEmailStore, SesAppMailer } from "../app-email/store.js";
import { CostGate, pauseBeforeCostRetry } from "../app-cost/meter.js";
import { DynamoAppCostStore } from "../app-cost/store.js";
import { serverCodeOn } from "../app-server/router.js";
import { DynamoAppTokenStore } from "../app-token/store.js";
import { clientSettings, HTTP_TIMEOUTS } from "../aws.js";
import type { HttpRequest, HttpResponse } from "../http.js";
import { REGION, TABLE_NAME } from "../settings.js";
import { readSettings } from "../workshop/store.js";

/**
 * Ticket 3.34: `POST /api/apps/{nickname}/email`, apps' emails through the workshop's sender (server key only). Rules
 * in ../app-email/email.ts.
 */

/** One JSON line per request: outcome, status, duration and counts (never the app, an address, the subject or the text). */
export function logEntry(entry: EmailLogEntry): void {
  console.log(JSON.stringify(entry));
}

export function createHandler(deps: AppEmailDeps): (event: HttpRequest) => Promise<HttpResponse> {
  return (event) => handleEmailRequest(event, deps);
}

let live: ((event: HttpRequest) => Promise<HttpResponse>) | undefined;

export async function handler(event: HttpRequest): Promise<HttpResponse> {
  live ??= ((table) =>
    createHandler({
      tokens: new DynamoAppTokenStore(table, TABLE_NAME),
      store: new DynamoAppEmailStore(table, TABLE_NAME),
      // One attempt: a retried send could reach the recipient twice.
      mailer: new SesAppMailer(new SESv2Client({ region: REGION, maxAttempts: 1, requestHandler: new NodeHttpHandler({ ...HTTP_TIMEOUTS }) })),
      gate: new CostGate(new DynamoAppCostStore(table, TABLE_NAME), () => new Date(), () => pauseBeforeCostRetry()),
      // The admin's switch "Apps may run server code" (emails are server code's), read at every call.
      switchedOn: async () => serverCodeOn(await readSettings(table, TABLE_NAME)),
      now: () => new Date(),
      sleep: async (ms) => {
        await delay(ms);
      },
      log: logEntry,
    }))(new DynamoDBClient(clientSettings()));
  return live(event);
}
