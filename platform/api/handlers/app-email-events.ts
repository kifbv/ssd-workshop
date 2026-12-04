import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { handleEmailEvent, type EmailEventDeps, type EmailEventLogEntry, type SesEventBridgeEvent } from "../app-email/events.js";
import { DynamoEmailEventStore } from "../app-email/store.js";
import { clientSettings } from "../aws.js";
import { TABLE_NAME } from "../settings.js";
import { errorName } from "../sign-in/code-request.js";

/**
 * Ticket 3.34: SES's bounce and complaint events for apps' emails, from the EventBridge rule `ssd-workshop-email-events`
 * (access stack). Rules in ../app-email/events.ts. The event holds recipients' addresses: never logged.
 */

/** One JSON line per event: outcome, kind, app and count (never an address). */
export function logEntry(entry: EmailEventLogEntry): void {
  console.log(JSON.stringify(entry));
}

export function createHandler(deps: EmailEventDeps): (event: SesEventBridgeEvent) => Promise<void> {
  return async (event) => {
    try {
      await handleEmailEvent(event, deps);
    } catch (error) {
      // A bare error (no message or cause from the event): EventBridge tries the event again.
      const name = errorName(error);
      deps.log({ event: "app-email-event", outcome: "error", error: name });
      // eslint-disable-next-line preserve-caught-error -- no cause: the error may carry the event's addresses
      throw new Error(`app email event failed: ${name}`);
    }
  };
}

let live: ((event: SesEventBridgeEvent) => Promise<void>) | undefined;

export async function handler(event: SesEventBridgeEvent): Promise<void> {
  live ??= createHandler({ store: new DynamoEmailEventStore(new DynamoDBClient(clientSettings()), TABLE_NAME), now: () => new Date(), log: logEntry });
  return live(event);
}
