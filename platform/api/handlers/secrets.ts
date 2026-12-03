import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { SSMClient } from "@aws-sdk/client-ssm";
import { clientSettings } from "../aws.js";
import { DynamoConversationStore } from "../conversation/store.js";
import type { HttpRequest, HttpResponse } from "../http.js";
import { DynamoParticipantStore } from "../participant/store.js";
import { handleSecretsRequest, type SecretsDeps, type SecretsLogEntry } from "../secrets/secrets.js";
import { AwsSecretStore } from "../secrets/store.js";
import { TABLE_NAME } from "../settings.js";

/**
 * The Secrets form's routes (ticket 3.31): `GET /api/secrets`, `PUT /api/secrets/{name}` and `DELETE /api/secrets/{name}`,
 * behind the one session check. Rules in ../secrets/. Not the conversation function: a value never reaches a prompt.
 */

/** One JSON line per request: route, outcome, status, the secret's name and an error name only (never a value or a body). */
export function logEntry(entry: SecretsLogEntry): void {
  console.log(JSON.stringify(entry));
}

/** The handler on given dependencies (tests pass in-memory fakes). */
export function createHandler(deps: SecretsDeps): (event: HttpRequest) => Promise<HttpResponse> {
  return (event) => handleSecretsRequest(event, deps);
}

let live: ((event: HttpRequest) => Promise<HttpResponse>) | undefined;

/** The clients are created once per Lambda instance, on first use; the region is explicit. */
export async function handler(event: HttpRequest): Promise<HttpResponse> {
  if (live === undefined) {
    const dynamo = new DynamoDBClient(clientSettings());
    live = createHandler({
      sessions: new DynamoParticipantStore(dynamo, TABLE_NAME),
      specs: new DynamoConversationStore(dynamo, TABLE_NAME),
      store: new AwsSecretStore(new SSMClient(clientSettings()), dynamo, TABLE_NAME),
      now: () => new Date(),
      log: logEntry,
    });
  }
  return live(event);
}
