import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { clientSettings } from "../aws.js";
import { handleFacilitatorRequest, type FacilitatorDeps, type FacilitatorLogEntry } from "../facilitator/facilitator.js";
import { DynamoFacilitatorStore } from "../facilitator/store.js";
import type { HttpRequest, HttpResponse } from "../http.js";
import { DynamoParticipantStore } from "../participant/store.js";
import { TABLE_NAME } from "../settings.js";

/**
 * The facilitator routes (ticket 3.10): the dashboard's list (`GET /api/facilitator/participants`), a participant's
 * conversation log and the actions (Retry, Pause, Resume, Add budget; ticket 3.40
 * removed Approve and Reject), behind the one session check and
 * for facilitators and the admin only. Rules in ../facilitator/. Its own function, so its writes are on a role no
 * participant route runs as.
 */

/** One JSON line per request: route and outcome only (never a token, an id, a nickname, a text or the body). */
export function logEntry(entry: FacilitatorLogEntry): void {
  console.log(JSON.stringify(entry));
}

/** The handler on given dependencies (tests pass in-memory fakes). */
export function createHandler(deps: FacilitatorDeps): (event: HttpRequest) => Promise<HttpResponse> {
  return (event) => handleFacilitatorRequest(event, deps);
}

let live: ((event: HttpRequest) => Promise<HttpResponse>) | undefined;

/** The client is created once per Lambda instance, on first use. */
export async function handler(event: HttpRequest): Promise<HttpResponse> {
  if (live === undefined) {
    const client = new DynamoDBClient(clientSettings());
    live = createHandler({
      // The session check's reads and deletes only (this role cannot claim nicknames).
      sessions: new DynamoParticipantStore(client, TABLE_NAME),
      store: new DynamoFacilitatorStore(client, TABLE_NAME),
      now: () => new Date(),
      log: logEntry,
    });
  }
  return live(event);
}
