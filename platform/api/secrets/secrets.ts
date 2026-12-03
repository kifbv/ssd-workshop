// The Secrets form's routes (ticket 3.31). A secret an app needs is named in the spec's "## Secrets" section; the
// participant types its value on the workshop page, and it travels once, over HTTPS, to this function (never the
// conversation function), which stores it as an SSM SecureString at `/ssd-workshop/apps/<lower-cased nickname>/<NAME>`.
// Only the app's own server code (ticket 3.32) will read it.
//
//   GET    /api/secrets         the caller's app's secrets: each name the spec lists, what it is for, and when it was set
//   PUT    /api/secrets/{name}  `{ "value": "..." }`: save or replace one (only a name the spec lists)
//   DELETE /api/secrets/{name}  remove one (also a name the spec no longer lists)
//
// Every route starts with the one session check and acts only on the caller's own app (the session's nickname: nothing
// in the request names an app). The value is never logged, stored in the table, returned or sent anywhere but SSM;
// answers carry the name and the date only. Refusals are 401 (signed out) or 404, never the status the distribution turns into its 404 page (statuses.test.ts).
import {
  isJsonContentType,
  jsonResponse,
  readJsonObject,
  unsupportedMediaTypeResponse,
  type HttpRequest,
  type HttpResponse,
} from "../http.js";
import { FAILED_MESSAGE, NOT_FOUND_MESSAGE } from "../participant/participant.js";
import { requireSession, type ParticipantRecord, type SessionReader } from "../session/session.js";
import { errorName } from "../sign-in/code-request.js";
import { MAX_SECRETS, SECRET_NAME_PATTERN, specSecrets, type SpecSecret } from "../conversation/spec.js";
import type { ConversationStore } from "../conversation/state.js";
import { SECRET_TEXTS } from "../workshop/texts.js";

export const LIST_ROUTE = "GET /api/secrets";
export const SAVE_ROUTE = "PUT /api/secrets/{name}";
export const REMOVE_ROUTE = "DELETE /api/secrets/{name}";
export const SECRETS_ROUTES = [LIST_ROUTE, SAVE_ROUTE, REMOVE_ROUTE] as const;

/** A secret's value: 1 to 4,096 bytes of UTF-8 (an SSM standard parameter holds at most 4 KB). */
export const MAX_SECRET_VALUE_BYTES = 4096;
/** 4,096 bytes as JSON escapes (up to 6 bytes for one byte of value, `\u0001`) plus the field: anything larger is refused unread. */
export const SECRET_BODY_LIMITS = { maxBodyBytes: 6 * MAX_SECRET_VALUE_BYTES + 64, maxRawBodyBytes: 8 * MAX_SECRET_VALUE_BYTES + 128 } as const;

/** One stored secret of an app: its name and when it was set (never its value). */
export interface StoredSecret {
  name: string;
  /** ISO 8601. */
  setAt: string;
}

/** Where secrets live: values in SSM, the dates in the table. */
export interface SecretStore {
  /** The app's stored secrets (names and dates only). */
  list(nickname: string): Promise<StoredSecret[]>;
  /** Saves or replaces one value (SSM SecureString), then notes when. */
  save(nickname: string, name: string, value: string, setAtIso: string): Promise<void>;
  /** Removes one value (already gone is fine), then its date. */
  remove(nickname: string, name: string): Promise<void>;
}

/** What the routes read of the caller's conversation: which spec versions the pages show. */
export type SpecReader = Pick<ConversationStore, "getConversation" | "getSpec">;

export type SecretsRoute = "list" | "save" | "remove" | "unknown";
export type SecretsOutcome =
  | "ok"
  | "saved"
  | "removed"
  | "unauthorized"
  | "removed-person"
  | "not-found"
  | "not-in-spec"
  | "too-many"
  | "invalid-request"
  | "unsupported-media-type"
  | "failed";

/** The only things ever logged: route, outcome, status, the secret's name (a spec's words, never a value) and an error name. */
export interface SecretsLogEntry {
  event: "secrets";
  route: SecretsRoute;
  outcome: SecretsOutcome;
  status: number;
  name?: string;
  error?: string;
}

export interface SecretsDeps {
  sessions: SessionReader;
  specs: SpecReader;
  store: SecretStore;
  now: () => Date;
  log: (entry: SecretsLogEntry) => void;
}

interface Result {
  outcome: SecretsOutcome;
  response: HttpResponse;
  error?: string;
}

const notFound = (message: string = NOT_FOUND_MESSAGE, outcome: SecretsOutcome = "not-found"): Result => ({
  outcome,
  response: jsonResponse(404, { message }),
});

/**
 * The secrets the caller's pages show: those of the approved spec (step 4's live spec, or the one being built) and of an
 * open proposed change, or else of the newest version (step 2). Each name once, at most MAX_SECRETS.
 */
export async function secretsInSpec(participantId: string, specs: SpecReader): Promise<SpecSecret[]> {
  const conversation = await specs.getConversation(participantId);
  const versions = [conversation?.approvedSpecVersion, conversation?.proposedSpecVersion].filter((v): v is number => v !== undefined);
  if (versions.length === 0 && conversation?.latestSpecVersion !== undefined) versions.push(conversation.latestSpecVersion);
  const found: SpecSecret[] = [];
  for (const version of [...new Set(versions)]) {
    const spec = await specs.getSpec(participantId, version);
    for (const secret of spec === undefined ? [] : specSecrets(spec.text)) {
      if (found.length < MAX_SECRETS && !found.some((s) => s.name === secret.name)) found.push(secret);
    }
  }
  return found;
}

/** `GET /api/secrets`: the spec's secrets in its order, then stored ones the spec no longer names (so they can be removed). */
async function list(participant: ParticipantRecord, deps: SecretsDeps): Promise<Result> {
  if (participant.nickname === undefined) return { outcome: "ok", response: jsonResponse(200, { secrets: [] }) };
  const [named, stored] = await Promise.all([secretsInSpec(participant.id, deps.specs), deps.store.list(participant.nickname)]);
  const setAt = new Map(stored.map((s) => [s.name, s.setAt]));
  const secrets = [
    ...named.map((s) => ({ name: s.name, purpose: s.purpose, inSpec: true, setAt: setAt.get(s.name) ?? null })),
    ...stored
      .filter((s) => !named.some((n) => n.name === s.name))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((s) => ({ name: s.name, purpose: "", inSpec: false, setAt: s.setAt })),
  ];
  return { outcome: "ok", response: jsonResponse(200, { secrets }) };
}

/** The value of a save request, or why it is refused. Never echoes the value. */
function readValue(request: HttpRequest): { value: string } | { refusal: Result } {
  const invalid = (message: string): { refusal: Result } => ({ refusal: { outcome: "invalid-request", response: jsonResponse(400, { message }) } });
  const body = readJsonObject(request, SECRET_BODY_LIMITS);
  if (body === undefined) return invalid(oversized(request) ? SECRET_TEXTS.badValue : SECRET_TEXTS.badRequest);
  const raw = body["value"];
  if (typeof raw !== "string" || Object.keys(body).some((k) => k !== "value")) return invalid(SECRET_TEXTS.badRequest);
  // Spaces and line breaks around a pasted key are not part of it.
  const value = raw.trim();
  if (value === "" || Buffer.byteLength(value, "utf8") > MAX_SECRET_VALUE_BYTES) return invalid(SECRET_TEXTS.badValue);
  return { value };
}

function oversized(request: HttpRequest): boolean {
  if (typeof request.body !== "string") return false;
  if (Buffer.byteLength(request.body, "utf8") > SECRET_BODY_LIMITS.maxRawBodyBytes) return true;
  const raw = request.isBase64Encoded === true ? Buffer.from(request.body, "base64").toString("utf8") : request.body;
  return Buffer.byteLength(raw, "utf8") > SECRET_BODY_LIMITS.maxBodyBytes;
}

/** `PUT /api/secrets/{name}`: only a name the spec lists, at most MAX_SECRETS stored per app. */
async function save(request: HttpRequest, participant: ParticipantRecord, name: string, deps: SecretsDeps): Promise<Result> {
  if (!isJsonContentType(request)) return { outcome: "unsupported-media-type", response: unsupportedMediaTypeResponse() };
  const read = readValue(request);
  if ("refusal" in read) return read.refusal;
  const nickname = participant.nickname;
  if (nickname === undefined) return notFound();
  const named = await secretsInSpec(participant.id, deps.specs);
  if (!named.some((s) => s.name === name)) return notFound(SECRET_TEXTS.notInSpec, "not-in-spec");
  const stored = await deps.store.list(nickname);
  if (stored.length >= MAX_SECRETS && !stored.some((s) => s.name === name)) {
    return { outcome: "too-many", response: jsonResponse(409, { message: SECRET_TEXTS.tooMany, reason: "too-many" }) };
  }
  const setAt = deps.now().toISOString();
  await deps.store.save(nickname, name, read.value, setAt);
  return { outcome: "saved", response: jsonResponse(200, { name, setAt }) };
}

/** `DELETE /api/secrets/{name}`: any well-formed name of the caller's app; one already gone answers the same. */
async function remove(participant: ParticipantRecord, name: string, deps: SecretsDeps): Promise<Result> {
  const nickname = participant.nickname;
  if (nickname === undefined) return notFound();
  await deps.store.remove(nickname, name);
  return { outcome: "removed", response: jsonResponse(200, { name, setAt: null }) };
}

function routeOf(request: HttpRequest): SecretsRoute {
  if (request.routeKey === LIST_ROUTE) return "list";
  if (request.routeKey === SAVE_ROUTE) return "save";
  if (request.routeKey === REMOVE_ROUTE) return "remove";
  return "unknown";
}

/** The secret's name from the path, when it is well formed (else nothing is read, and it is never logged). */
function nameOf(request: HttpRequest): string | undefined {
  const name = request.pathParameters?.["name"];
  return typeof name === "string" && SECRET_NAME_PATTERN.test(name) ? name : undefined;
}

/** Routes one request; a table or SSM failure is a 500 with a generic message (logged by error name only). */
export async function handleSecretsRequest(request: HttpRequest, deps: SecretsDeps): Promise<HttpResponse> {
  const route = routeOf(request);
  const name = route === "save" || route === "remove" ? nameOf(request) : undefined;
  let result: Result;
  try {
    const session = await requireSession(request, { sessions: deps.sessions, now: deps.now });
    if (!session.ok) result = { outcome: session.reason === "removed" ? "removed-person" : "unauthorized", response: session.response };
    else if (route === "list") result = await list(session.participant, deps);
    else if (route === "unknown" || name === undefined) result = notFound();
    else if (route === "save") result = await save(request, session.participant, name, deps);
    else result = await remove(session.participant, name, deps);
  } catch (error) {
    result = { outcome: "failed", response: jsonResponse(500, { message: FAILED_MESSAGE }), error: errorName(error) };
  }
  deps.log({
    event: "secrets",
    route,
    outcome: result.outcome,
    status: result.response.statusCode,
    ...(name === undefined ? {} : { name }),
    ...(result.error === undefined ? {} : { error: result.error }),
  });
  return result.response;
}
