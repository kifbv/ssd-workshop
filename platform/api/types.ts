/**
 * Items of the single DynamoDB table `ssd-workshop-data` (ticket 1.1).
 *
 * Key scheme (string keys `pk` and `sk`; build them with keys.ts):
 *
 * | Item                 | pk                     | sk                   | Expires (TTL `expiresAt`) |
 * | -------------------- | ---------------------- | -------------------- | ------------------------- |
 * | Allow-list entry     | `EMAIL#<email>`        | `ALLOW`              | never                     |
 * | Sign-in codes        | `EMAIL#<email>`        | `CODE`               | yes (latest code expiry)  |
 * | Code requests        | `EMAIL#<email>`        | `CODE_REQUESTS`      | yes (1 hour after last)   |
 * | Session              | `SESSION#<token hash>` | `SESSION`            | yes (8 hours)             |
 * | Participant          | `PARTICIPANT#<id>`     | `PROFILE`            | never                     |
 * | Conversation message | `PARTICIPANT#<id>`     | `MSG#<message id>`   | never                     |
 * | Assistant reply      | `PARTICIPANT#<id>`     | `MSG#<message id>-r` | never                     |
 * | Conversation state   | `PARTICIPANT#<id>`     | `CONVERSATION`       | never                     |
 * | Usage                | `PARTICIPANT#<id>`     | `USAGE`              | never                     |
 * | Spec version         | `PARTICIPANT#<id>`     | `SPEC#<0001..9999>`  | never                     |
 * | Nickname claim       | `NICK#<nickname>`      | `NICK`               | never                     |
 * | App live marker      | `APP#<nickname>`       | `LIVE`               | never                     |
 * | App data value       | `APPDATA#<nickname>`   | `DATA#<key>`         | never                     |
 * | App data usage       | `APPDATA#<nickname>`   | `DATA_USAGE`         | never                     |
 * | Build                | `BUILD#<build id>`     | `BUILD`              | never                     |
 * | Launch watch entry   | `LAUNCHES`             | `BUILD#<build id>`   | never (removed by check)  |
 * | Workshop settings    | `SETTINGS`             | `SETTINGS`           | never                     |
 *
 * - `<email>` is trimmed and lower-cased (`normalizeEmail`). Email addresses are
 *   personal data: they live only in `EMAIL#` keys and in `AllowListEntry.email` (and, sealed
 *   under the session token, in `SessionItem.allowRef`),
 *   and are never logged, shown to other participants or published.
 * - `<nickname>` in a `NICK#` key is lower-cased, so a nickname is unique regardless of case.
 * - `<nickname>` in `APP#` and `APPDATA#` keys is lower-cased too. The live marker (written by the
 *   deployer, ticket 2.5) and the app's data (written by anyone with the app's address through the
 *   data API, ticket 2.4) live in different partitions, so the data API's role, limited to
 *   `APPDATA#*`, can neither make an app live nor take it off.
 * - A participant's profile, conversation and usage share one partition, so every
 *   read by a participant names their own id and cannot reach another's items.
 * - Message ids sort by time (they start with the ISO creation time), so a query on
 *   `begins_with(sk, "MSG#")` returns the conversation in order, and a message is
 *   read with one GetItem on (participant id, message id).
 * - Codes and session tokens are stored only as hashes. `expiresAt` is in epoch
 *   seconds; DynamoDB deletes expired items within a few days, so readers still
 *   compare `expiresAt` with the clock.
 *
 * Later tickets add fields and item types as they need them (and a line in
 * docs/decisions.md).
 */

export type Role = "participant" | "facilitator" | "admin";

/**
 * Where a participant is in the workshop (phase 1 covers clarify and spec). `approved` while the readiness
 * check runs, then `building` once it passed and the build was queued (ticket 2.7), or back to `spec`.
 */
export type Step = "nickname" | "clarify" | "spec" | "approved" | "building";

interface Keyed {
  pk: string;
  sk: string;
}

/** Who may sign in (ticket 1.3). */
export interface AllowListEntry extends Keyed {
  type: "allow";
  /** Trimmed and lower-cased. Personal data: never logged or shown to others. */
  email: string;
  group: string;
  role: Role;
  /** Set once the person has signed in and has a participant record. */
  participantId?: string;
  /** ISO 8601. */
  createdAt: string;
}

/** One code sent by email (ticket 1.4). */
export interface CodeEntry {
  /** Hash of the 6-digit code; the code itself is never stored. */
  codeHash: string;
  /** Epoch seconds: the code is valid until then (10 minutes). */
  expiresAt: number;
}

/**
 * The live sign-in codes of one email (ticket 1.4). A new code does not cancel the earlier ones:
 * every unexpired code stays valid (at most 5; expired ones are pruned on write), so a stranger
 * asking for a code cannot cancel the one a participant is typing.
 */
export interface CodeItem extends Keyed {
  type: "code";
  /** Unexpired codes, oldest first, at most 5. */
  codes: CodeEntry[];
  /** Wrong tries so far, shared by all the codes; the whole item is burned at 5 (ticket 1.5). */
  attempts: number;
  /** Bumped on every write; a write names the version it read (two writers cannot lose a code). */
  version: number;
  /** Epoch seconds (TTL attribute): the latest code's expiry. */
  expiresAt: number;
}

/**
 * When codes were sent to one allow-listed email in the last hour (ticket 1.4): at most 5.
 * Only written for allow-listed emails, so no stranger's address is ever stored.
 */
export interface CodeRequestsItem extends Keyed {
  type: "code-requests";
  /** Epoch seconds of each code sent within the last hour, oldest first. */
  sentAt: number[];
  /** Bumped on every write; a write names the version it read (two requests at once cannot both pass). */
  version: number;
  /** Epoch seconds (TTL attribute): one hour after the newest send. */
  expiresAt: number;
}

/** A signed-in browser (ticket 1.5). */
export interface SessionItem extends Keyed {
  type: "session";
  /** Hash of the cookie's token; the token itself is never stored. */
  tokenHash: string;
  participantId: string;
  /** Epoch seconds (TTL attribute). */
  expiresAt: number;
  /** ISO 8601. */
  createdAt: string;
  /**
   * The allow-list entry's address, sealed (AES-256-GCM) under a key derived from the session token, which only the
   * browser's cookie holds (ticket 3.1, `sealAllowRef` in session/session.ts): the session check re-reads the entry
   * at every call. Never readable from the table alone.
   */
  allowRef: string;
}

/** A person taking the workshop, facilitators and admins included (ticket 1.5). */
export interface Participant extends Keyed {
  type: "participant";
  id: string;
  /** 3 to 20 letters, digits or dashes; unique regardless of case. Unset until chosen. */
  nickname?: string;
  role: Role;
  group: string;
  step: Step;
  /** ISO 8601. */
  createdAt: string;
  /**
   * ISO 8601: when `step` last changed (ticket 3.2), set in the same update as every step change. Absent until the
   * first change after ticket 3.2 (a new profile starts its first step at `createdAt`).
   */
  stepSince?: string;
  /** US dollars a facilitator granted on top of the workshop's budget (ticket 3.2; absent reads as 0). */
  extraBudget?: number;
  /** A facilitator's Pause (ticket 3.2; absent reads as false). */
  paused?: boolean;
  /** Change requests built so far (ticket 3.2; absent reads as 0). Read through `limitsFromItem` (workshop/settings.ts). */
  changeRequestsUsed?: number;
}

/**
 * The claim on a nickname (ticket 1.5), keyed by its lower-cased form, so a nickname is unique
 * regardless of case. Written in one transaction with the participant's nickname.
 */
export interface NicknameClaim extends Keyed {
  type: "nick";
  /** As the participant typed it. */
  nickname: string;
  participantId: string;
  /** ISO 8601. */
  createdAt: string;
}

export type MessageAuthor = "participant" | "assistant";

/**
 * Where a participant message is (ticket 1.7): `pending` until the AI worker is done, then `done`
 * (answered), `declined` (off the workshop's path, or rejected by a facilitator), `flagged`
 * (waiting for a facilitator) or `failed` (the AI call failed; the participant can send again).
 * Ticket 3.39: the guardrail is gone, so only messages stored before it are `flagged`; ticket 3.40 removed the
 * facilitator holds, so nothing ends a message `declined` or decides a `flagged` one any more. Both statuses stay
 * readable so the history shows them as before (a `flagged` one with no reply, as it always showed).
 */
export type MessageStatus = "pending" | "done" | "declined" | "flagged" | "failed";

/** The guardrail check's verdict on a participant message (ticket 1.7; only on messages stored before ticket 3.39). */
export type GuardrailVerdict = "on-path" | "decline" | "flag";

/** Tokens and US dollars of one or more AI calls. */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  /** US dollars. */
  costUsd: number;
}

/**
 * A message the participant sent (ticket 1.7), at `MSG#<message id>`. The id and the participant
 * id are read from the keys (not stored twice). The answer call's tokens and cost are on the reply; messages stored
 * before ticket 3.39 also keep the guardrail call's here (the fields below, read only as old data).
 */
export interface ParticipantMessageItem extends Keyed {
  type: "message";
  author: "participant";
  /** The step the message belongs to. */
  step: Step;
  text: string;
  status: MessageStatus;
  /** ISO 8601. */
  createdAt: string;
  /** Epoch seconds when it (last) became pending: a pending message older than 20 minutes counts as failed. */
  pendingSince: number;
  /**
   * Set by a facilitator's approval of a flagged message before ticket 3.40 (which removed approvals): the SHA-256 (hex)
   * of the approved text. Old data, read by nothing; no role writes it any more.
   */
  approvedTextHash?: string;
  verdict?: GuardrailVerdict;
  /** The guardrail's short reason, on messages stored before ticket 3.39 (for facilitators; never logged). */
  verdictReason?: string;
  /** The guardrail's in-scope suggestion, on messages stored before ticket 3.39, used in a rejection. */
  suggestion?: string;
  guardrailInputTokens?: number;
  guardrailOutputTokens?: number;
  guardrailCostUsd?: number;
  /**
   * Ticket 3.6: `change-build` on the request Build this change stores (text CHANGE_BUILD_REQUEST, step `building`),
   * written only by that route: the AI worker runs the readiness check and queues a change build for it. A participant's
   * own message never has it.
   */
  request?: "change-build";
}

/**
 * How a reply came about: an AI answer, a decline, the neutral failure text, or (ticket 3.3) the budget text when the
 * participant's AI budget was used and no AI call was made, or (ticket 3.6, `limit`) "You've used your 5 changes." when
 * every change request was used and no AI call was made.
 */
export type ReplyKind = "answer" | "decline" | "failure" | "budget" | "limit";

/**
 * The assistant's reply to one participant message (ticket 1.7), at `MSG#<message id>-r`, so it
 * sorts right after the message. An `answer` also stores what was sent to the model and the answer
 * call's tokens and cost.
 */
export interface AssistantMessageItem extends Keyed {
  type: "message";
  author: "assistant";
  /** The step is the message's (the reply sorts right after it), so it is not stored twice. */
  text: string;
  kind: ReplyKind;
  /** The participant message this answers. */
  replyTo: string;
  /** Set (true) on an answer in which the AI offered to write the spec (ticket 1.8). */
  offersSpec?: boolean;
  /** Set on an answer that saved a new version of the spec (ticket 1.9): that version's number. */
  specVersion?: number;
  /** ISO 8601. */
  createdAt: string;
  /** The participant's text as sent to the model (answers only). */
  prompt?: string;
  modelId?: string;
  /** Version of the system prompt (answers only), e.g. `clarify-v1`. */
  promptVersion?: string;
  /** Earlier messages sent along as context (answers only). */
  historyCount?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

export type ConversationMessage = ParticipantMessageItem | AssistantMessageItem;

/**
 * As stored: `open`, or `waiting` for a facilitator's decision on a flagged message (ticket 1.7). Since ticket 3.40 nothing
 * writes `waiting`, and a conversation stored so reads as `open` with nothing in flight (its participant can write again).
 */
export type ConversationState = "open" | "waiting";

/**
 * A participant's conversation (ticket 1.7), at `CONVERSATION`: its state and the one message in
 * flight (pending; before ticket 3.40 also flagged). Written only with conditions, so two sends at once cannot both pass.
 */
export interface ConversationItem extends Keyed {
  type: "conversation";
  state: ConversationState;
  /** The message in flight; absent when none. */
  pendingId?: string;
  /** Epoch seconds: when `pendingId` (last) became pending. */
  pendingSince?: number;
  /** The newest spec version (ticket 1.9), written by the AI worker with the version. */
  latestSpecVersion?: number;
  /**
   * The version the participant approved (ticket 1.9). Once set, no message is accepted any more
   * (until phase 2's build flow takes over).
   */
  approvedSpecVersion?: number;
  /**
   * The build the readiness check started (ticket 2.7), written in the same transaction as the build and the
   * step `building`: `GET /api/build` reads it to find the caller's own build.
   */
  buildId?: string;
  /**
   * Ticket 3.6: the spec version a change answer proposed and the participant has not yet built or put aside (Build this
   * change, Not this one). Written by the AI worker with the version; removed when its change build is queued or by Not
   * this one. From the first build on, `approvedSpecVersion` is the version last built (the live one, or the one building).
   */
  proposedSpecVersion?: number;
  /** Ticket 3.6: three suggested changes (each under 80 characters), written once by the AI worker after the app went live. */
  suggestions?: string[];
  /** Ticket 3.6: when the suggestions were last asked for (ISO 8601), so a page load asks again only after a while. */
  suggestionsRequestedAt?: string;
  /** ISO 8601. */
  updatedAt: string;
}

/**
 * One version of a participant's spec (ticket 1.9), at `SPEC#<version, 4 digits>`. Written once by
 * the AI worker, in the transaction that stores the answer that made it; only `approvedAt` is added
 * later (by the approval). Readers require `specVersion`, which only the AI worker's role may write.
 */
export interface SpecItem extends Keyed {
  type: "spec";
  specVersion: number;
  /** The spec as Markdown: a title, a Mermaid diagram and the sections (platform/api/conversation/spec.ts). */
  text: string;
  /** The participant message whose answer made this version. */
  messageId: string;
  /** ISO 8601. */
  createdAt: string;
  /** ISO 8601: set when the participant approved this version (from ticket 3.6 also: pressed Build this change on it). */
  approvedAt?: string;
  /** Ticket 3.6: a version a change answer proposed carries its "What changes" list (1 to 5 short lines). */
  whatChanges?: string[];
}

/** Running totals of a participant's AI use (ticket 1.7; the $5 cap is phase 3). */
export interface UsageItem extends Keyed, TokenUsage {
  type: "usage";
  participantId: string;
  /** ISO 8601. */
  updatedAt: string;
}

/**
 * An app is live (ticket 2.4): written by the deployer (ticket 2.5) when it publishes the app. The data
 * API answers only for apps that have one, and requires `liveAt`.
 */
export interface AppLiveItem extends Keyed {
  type: "app-live";
  /** As the participant typed it. */
  nickname: string;
  /** ISO 8601: when the app first went live. */
  liveAt: string;
}

/** One JSON value an app keeps (ticket 2.4), written only through the data API. */
export interface AppDataItem extends Keyed {
  type: "app-data";
  /** The value as canonical JSON text (`JSON.stringify` of the parsed body). */
  value: string;
  /** UTF-8 bytes of `value`: what counts towards the limits. */
  bytes: number;
  /** ISO 8601. */
  updatedAt: string;
}

/**
 * An app's data totals (ticket 2.4): the sum of its values' `bytes` and the number of keys, updated in
 * the same transaction as every value, with conditions that keep them within 10 MB and 500 keys (ticket 3.17).
 */
export interface AppDataUsageItem extends Keyed {
  type: "app-data-usage";
  bytes: number;
  keys: number;
  /** ISO 8601. */
  updatedAt: string;
  /**
   * The UTC day (YYYY-MM-DD) that `writtenBytes` counts: the daily write budget (50 MB per app and
   * day, each write counting what DynamoDB bills it, `writeCost` in app-data/data.ts), kept within it
   * by the same transaction's condition. The first write of a later day starts the count again.
   */
  writeDay: string;
  writtenBytes: number;
  /**
   * Each stored value's `bytes`, by data key, changed in the same transaction as the value: a write
   * reads only this item, never the value item (DynamoDB bills a read on the whole item's size).
   */
  sizes: Record<string, number>;
}

/** Where a build is: queued and building (ticket 2.7, 2.8), then the deployer's deploying, live or failed (2.5). */
export type BuildStatus = "queued" | "building" | "deploying" | "live" | "failed";

/**
 * One build of an app (ticket 2.5 defines it; ticket 2.7 creates it; the builder, ticket 2.8, claims it, writes its feed
 * and `pushedCommit`, or marks it failed, naming only BUILDER_BUILD_UPDATE_ATTRIBUTES). The deployer only updates an existing
 * build, and only `status`, `updatedAt`, `deployedCommit`, `failureReasons` and `finishedAt`
 * (`DEPLOYER_BUILD_UPDATE_ATTRIBUTES` in infra/lib/config.ts, which also lists the compared `nickname` and `pushedCommit`). It starts
 * a deploy only when the build's `nickname` equals the message's, its `pushedCommit` the message's commit, and its status
 * is `queued`, `building` or `deploying`.
 */
export interface BuildItem extends Keyed {
  type: "build";
  buildId: string;
  /**
   * As the participant typed it, exactly as the deploy message will carry it: the deployer compares the two exactly
   * (DynamoDB conditions cannot ignore case), so 2.7 and 2.8 must both use the participant's stored nickname.
   */
  nickname: string;
  /** The participant whose approved spec this build makes (ticket 2.7): `GET /api/build` answers only them. */
  participantId: string;
  status: BuildStatus;
  /** ISO 8601: when the readiness check created it (ticket 2.7). */
  createdAt: string;
  /** ISO 8601: the last status change. */
  updatedAt: string;
  /**
   * The commit the builder pushed to the app's repository (ticket 2.8), from GitHub's own answer: the deployer starts a
   * deploy only for a message naming exactly this commit (decision "(2.5) Deploy message", commit binding).
   */
  pushedCommit?: string;
  /**
   * The build's live feed (ticket 2.8, shown by ticket 2.10): the steps (`preparing`, `writing`, `checking`,
   * `committing`, `deploying`), each file the agent wrote, each page it read with WebFetch (the host only, never the
   * path or query; ticket 2.15) and each commit (id and fixed message), oldest first, each with its ISO time. File names are the agent's (anyone's text: pages render them with `textContent` only).
   */
  feed?: (
    | { kind: "step"; step: "preparing" | "writing" | "checking" | "committing" | "deploying"; at: string }
    | { kind: "file"; path: string; at: string }
    | { kind: "fetch"; host: string; at: string }
    | { kind: "commit"; sha: string; message: string; at: string }
  )[];
  /** The commit the deployer published (status `live`). */
  deployedCommit?: string;
  /**
   * Why the deploy failed (status `failed`): the deploy check's reasons, or a download or service problem. They quote
   * the participant's file names and lines (anyone's text; non-printable characters stored as `?`): pages render
   * them with `textContent` only.
   */
  failureReasons?: string[];
  /** ISO 8601: when the deployer finished (live or failed). */
  finishedAt?: string;
  /** The builder task's ARN (ticket 2.9, written by the launcher once RunTask answered; removed by a retry). */
  taskArn?: string;
  /** ISO 8601: when the launcher claimed the build (ticket 2.9). */
  launchedAt?: string;
  /**
   * Ticket 3.6: `first` (the build from the approved spec; also when absent, every build from before 3.6) or `change` (a
   * change request's build, which ticket 3.7's builder makes by editing the existing app). A retry keeps it.
   */
  kind?: "first" | "change";
  /** Ticket 3.6, change builds: which change this is (1 for the first change), for the commit message "Change 2: ...". */
  changeNumber?: number;
  /** Ticket 3.6, change builds: the spec version the build makes (the conversation's `approvedSpecVersion` names it too). */
  specVersion?: number;
  /**
   * Ticket 3.38: how many errors the builder's last page check still found when it handed the app over (a count only,
   * never page text; set by the builder with `pushedCommit`, absent when none were left or the check could not run).
   * `GET /api/build` says so once the build is live, and the page shows a note.
   */
  pageErrors?: number;
}

/**
 * The launcher's watch entry for a build it claimed (ticket 2.9): one partition `LAUNCHES`, so the stuck-build check
 * reads every running launch with one Query instead of scanning the table. Removed once the build's task stopped.
 * Only the launcher's role writes it (`LAUNCHER_LAUNCH_ATTRIBUTES` in infra/lib/config.ts).
 */
export interface LaunchItem extends Keyed {
  type: "launch";
  buildId: string;
  /** ISO 8601: when the claim happened. */
  claimedAt: string;
  /** Set once RunTask answered with a task. */
  taskArn?: string;
}

/**
 * The workshop's settings (ticket 3.2), one item at `SETTINGS` / `SETTINGS`, written only by the admin function
 * (`SETTINGS_UPDATE_ATTRIBUTES` in infra/lib/config.ts). Missing values read as the defaults ($10, no change limit, 15, Stop off;
 * `settingsFromItem` in workshop/settings.ts).
 */
export interface SettingsItem extends Keyed {
  type: "settings";
  /** US dollars of AI spend per participant, 0 to 50. */
  aiBudgetUsd: number;
  /** Change requests per participant, 0 to 20. */
  changeRequestsPerPerson: number;
  /** Builds running at once, 1 to 30. */
  buildsAtOnce: number;
  /** The global Stop (ticket 3.5 sets it; absent reads as false). */
  stopped?: boolean;
  /** ISO 8601: the last change. */
  updatedAt: string;
}

export type TableItem =
  | AllowListEntry
  | CodeItem
  | CodeRequestsItem
  | SessionItem
  | Participant
  | NicknameClaim
  | ConversationMessage
  | ConversationItem
  | SpecItem
  | UsageItem
  | AppLiveItem
  | AppDataItem
  | AppDataUsageItem
  | BuildItem
  | LaunchItem
  | SettingsItem;
