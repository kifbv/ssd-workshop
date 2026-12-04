// `npm run participant -- reset <nickname> [--yes]` (ticket 2.13): start a test participant's workshop over with the
// same sign-in. Without --yes it only says what it would delete. Run from your own machine with your own AWS
// credentials (AWS_PROFILE). The flow lives here with its outside world passed in, so it is tested against in-memory
// fakes; ./main.ts wires in the real ones. It composes the conversation reset (../conversation): same arguments, same
// "AI is answering" refusal, same conditional restart.
//
// Nothing it prints holds a message text, a participant id, an email address or a token; an error shows only its
// name, or a GitHubProblem's plain reason (written never to hold a token, a key or GitHub's answer). It prints the
// nickname and the repository's name: the operator asked for that participant (decision "(2.13) Names printed").
import { APP_MEDIA_TIMEOUT_SECONDS } from "../../api/app-media/media.js";
import { GitHubProblem } from "../../api/github/app.js";
import type { RepositoryAdmin } from "../../api/github/repository.js";
import { APPS_GITHUB_OWNER, appRepositoryName } from "../../api/settings.js";
import {
  aiAnswering,
  buildRunningMessage,
  errorName,
  parseConversationArgs,
  plural,
  runningBuild,
  STEP_NAMES,
  type ResetCommand,
} from "../conversation/command.js";
import type { ParticipantResetStore } from "./store.js";
import { deleteAppSecrets, type AppSecretValues } from "./app-secrets.js";
import { deleteAppServer, describeAppServer, type AppServerParts } from "./app-server.js";

export const USAGE = `Usage: npm run participant -- reset <nickname> [--yes]

  reset <nickname>         show what a reset would delete; changes nothing
  reset <nickname> --yes   start the participant's workshop over: delete their messages, the AI's replies and
                           every spec version, send them back to step 1 (Clarify), end their sign-ins to save
                           in apps (app write tokens), and delete their app's data, its photos and recordings,
                           its secrets (SSM parameters), its server code (function, role, log group), its
                           emails' stop and counters, its live marker and its GitHub repository

Kept: the allow-list entry, the nickname, sessions, AI usage totals and build records. The app's published
files stay online until the next build's deploy replaces them. It refuses while a build is queued, building
or deploying, or while the AI is answering. A run that stopped part way finishes on the next run.

Runs with your own AWS credentials (AWS_PROFILE): besides the table, SSM, S3 and CloudFront it needs
lambda:DeleteFunction, iam:ListAttachedRolePolicies, iam:DetachRolePolicy, iam:DeleteRole and logs:DeleteLogGroup
on ssd-workshop-app-server-<nickname>; reads the GitHub App's key from the secret ssd-workshop-github.`;

/** Ticket 3.18: the app's photos and recordings in the media bucket, and CloudFront's copies of them. */
export interface AppMediaFiles {
  /** Keys of every file of the app (under `app-media/<lower-cased nickname>/`). */
  list(nickname: string): Promise<string[]>;
  /** Deletes these files (a key already gone is fine). */
  remove(keys: readonly string[]): Promise<void>;
  /** Makes CloudFront stop serving the app's media (`/app-media/<lower-cased nickname>/*`). */
  forget(nickname: string): Promise<void>;
}

/** Ticket 3.31: the app's secrets in SSM (./app-secrets.ts, shared with the allow-list's `remove`). */
export type { AppSecretValues };

export interface ParticipantDeps {
  /** Called only once the arguments are accepted, so a usage error makes no AWS call. */
  createStore: () => ParticipantResetStore;
  /** Ticket 3.18: the media bucket and the distribution; called with createStore. */
  createMediaFiles: () => AppMediaFiles;
  /** Ticket 3.31: SSM Parameter Store; called with createStore. */
  createAppSecrets: () => AppSecretValues;
  /** Ticket 3.32 try 2: the app's server code (function, registry item, role, log group). */
  createAppServer: () => AppServerParts;
  /** Reads the GitHub App's secret and mints the administration token; called before anything changes. */
  openGitHub: () => Promise<RepositoryAdmin>;
  now: () => Date;
  /** Waits between the two passes over the app's data (see SETTLE_MS); injected so tests do not wait. */
  sleep: (ms: number) => Promise<void>;
  out: (line: string) => void;
  err: (line: string) => void;
}

/**
 * How long the reset waits after deleting the app's data before listing it again. The data API (ticket 2.4) reads the
 * live marker apart from its write transaction, so a write that read the marker just before the reset deleted it can
 * still commit afterwards; such a write normally lands within this pause and the second pass deletes it.
 */
export const SETTLE_MS = 2000;

/**
 * Ticket 3.18 try 2: how long the reset waits after the second pass before its last pass over the app's media. An upload
 * that read the live marker just before it went may run until the media function's timeout (APP_MEDIA_TIMEOUT_SECONDS)
 * and store its file late, even when cut off mid-flight before it could delete it itself; waiting longer than that
 * timeout (plus 5 s for a put S3 was still taking) means the last listing sees every such file.
 */
export const MEDIA_SETTLE_MS = (APP_MEDIA_TIMEOUT_SECONDS + 5) * 1000;

const KEPT = "Kept: allow-list entry, nickname, sessions, AI usage totals and build records.";

export function parseParticipantArgs(args: readonly string[]): ResetCommand | { error: string } {
  return parseConversationArgs(args);
}

/** "4 stored values and their totals", "no app data". */
function describeAppData(keys: readonly string[]): string {
  const values = keys.filter((k) => k.startsWith("DATA#")).length;
  const totals = keys.includes("DATA_USAGE");
  if (values === 0 && !totals) return "no app data";
  return `${plural(values, "stored value", "stored values")}${totals ? " and the app's data totals" : ""}`;
}

/** "3 photos and recordings", "no photos or recordings". */
function describeMedia(files: number): string {
  return files === 0 ? "no photos or recordings" : plural(files, "photo or recording", "photos and recordings");
}

/** "2 secrets", "no secrets". */
function describeSecrets(count: number): string {
  return count === 0 ? "no secrets" : plural(count, "secret", "secrets");
}

async function reset(command: ResetCommand, deps: ParticipantDeps, store: ParticipantResetStore, media: AppMediaFiles, secrets: AppSecretValues, server: AppServerParts): Promise<number> {
  const { nickname } = command;
  const participantId = await store.findParticipantId(nickname);
  if (participantId === undefined) {
    deps.err(`No participant has the nickname ${nickname}.`);
    return 1;
  }
  const step = await store.getStep(participantId);
  // A participant without a step 1 yet has no conversation to reset; their app's data and repository (keyed by the
  // nickname they claimed) are still cleaned.
  const stepName = step === undefined ? undefined : STEP_NAMES[step];
  const state = await store.getResetState(participantId);
  if (aiAnswering(state, deps.now())) {
    deps.err(`The AI is still answering ${nickname}'s last message; try again in a minute (after a crash, up to 20 minutes). Nothing changed.`);
    return 1;
  }
  const running = await runningBuild(store, state);
  if (running !== undefined) {
    deps.err(buildRunningMessage(nickname, running));
    return 1;
  }
  const items = stepName === undefined ? { messages: [], specs: [] } : await store.listResetItems(participantId);
  const appData = await store.listAppData(nickname);
  const mediaFiles = await media.list(nickname);
  const secretNames = new Set([...(await secrets.list(nickname)), ...(await store.listAppSecrets(nickname)).map((sk) => sk.replace(/^SECRET#/, ""))]);
  const live = await store.hasLiveMarker(nickname);
  // GitHub before any change: a missing secret or an unreachable GitHub stops the reset with nothing changed.
  const github = await deps.openGitHub();
  const repository = `${APPS_GITHUB_OWNER}/${appRepositoryName(nickname)}`;
  const repositoryExists = await github.exists(nickname);

  const conversation =
    stepName === undefined
      ? `${nickname} has not reached step 1 yet (no conversation)`
      : `${nickname} is at ${stepName}, with ${plural(items.messages.length, "message or reply", "messages and replies")} and ${plural(items.specs.length, "spec version", "spec versions")}`;
  if (!command.confirmed) {
    deps.out(`${conversation}.`);
    deps.out(`App: ${describeAppData(appData)}, ${describeMedia(mediaFiles.length)}, ${describeSecrets(secretNames.size)}, live marker ${live ? "present" : "absent"}, repository ${repository} ${repositoryExists ? "exists" : "already gone"}.`);
    deps.out(`Nothing changed. Run again with --yes to delete all of this${stepName === undefined ? "" : ` and send ${nickname} back to step 1 (Clarify)`}, including the app's edit link.`);
    deps.out(KEPT);
    return 0;
  }

  // Order (decision "(2.13) Reset order"): the step change comes first, so no new build can start (it needs an
  // approved spec) while the live marker, the data and the repository go; a retry finds no conversation, restarts
  // again harmlessly and repeats each delete, all of which accept "already gone".
  if (stepName !== undefined) {
    if (!(await store.restart(participantId, state, deps.now().toISOString()))) {
      deps.err(`${nickname} sent a message meanwhile; nothing changed. Try again in a minute.`);
      return 1;
    }
    await store.deleteItems(participantId, [...items.messages, ...items.specs]);
    deps.out(
      `Reset ${nickname}: deleted ${plural(items.messages.length, "message or reply", "messages and replies")} and ${plural(items.specs.length, "spec version", "spec versions")}; back at step 1 (Clarify).`,
    );
  }
  // Ticket 3.26: the app's edit link stops working at once (its lookup item goes with it); the sessions are kept. Deleted
  // again after the last pass below, in case a GET /api/build that read the live build before the restart made one.
  const editLinkDeleted = await store.deleteEditLink(nickname);
  // The live marker before the data: without it the data API answers 404 to every new request. A request that read the
  // marker just before it went can still commit its write after the first listing (the API does not re-check the
  // marker inside its transaction), so after a pause the data is listed and deleted once more; a write held up longer
  // than SETTLE_MS could still land afterwards (decision "(2.13) Reset order").
  // Ticket 3.18: the media the same way, files before their records. An upload that read the marker before it went and
  // stores its file after the first pass finds the marker gone when it finishes and deletes its own file; the second
  // pass catches what it had not yet cleaned. An upload cut off by the function's timeout before it could clean up
  // (ticket 3.18 try 2) is caught by a last media pass after MEDIA_SETTLE_MS, longer than that timeout. Then CloudFront
  // forgets the app's media (always: a run that stopped after the deletes still makes the cached copies go).
  const markerDeleted = await store.deleteLiveMarker(nickname);
  const passes = { data: [] as string[], files: [] as string[] };
  const mediaPass = async (): Promise<void> => {
    const files = await media.list(nickname);
    await media.remove(files);
    await store.deleteAppMedia(nickname, await store.listAppMedia(nickname));
    passes.files.push(...files);
  };
  const deletePass = async (): Promise<void> => {
    const data = await store.listAppData(nickname);
    await store.deleteAppData(nickname, data);
    passes.data.push(...data);
    await mediaPass();
  };
  await deletePass();
  await deps.sleep(SETTLE_MS);
  await deletePass();
  deps.out(`Waiting ${MEDIA_SETTLE_MS / 1000} s for uploads already under way, then deleting the app's photos and recordings once more.`);
  await deps.sleep(MEDIA_SETTLE_MS);
  await mediaPass();
  // Ticket 3.31: the app's secrets, values (SSM) then dates (table), after the waits above, so a save that was under way
  // when the reset began has landed and goes too (after the restart no spec names a secret, so no new save is accepted).
  const secretsDeleted = new Set([...secretNames, ...(await deleteAppSecrets(nickname, secrets, store))]).size;
  deps.out(`Deleted ${describeSecrets(secretsDeleted)} (values in SSM and their dates).`);
  const lateEditLink = await store.deleteEditLink(nickname);
  deps.out(editLinkDeleted || lateEditLink ? "Deleted the app's edit link: saving through it answers \"This link is view only.\"." : "The app had no edit link.");
  await media.forget(nickname);
  deps.out(`Deleted ${describeAppData([...new Set(passes.data)])}; ${markerDeleted ? "deleted the live marker" : "the live marker was already gone"}.`);
  deps.out(`Deleted ${describeMedia(new Set(passes.files).size)}; CloudFront stops serving the app's media within minutes.`);
  const removed = await github.remove(nickname);
  deps.out(removed ? `Repository ${repository} deleted.` : `Repository ${repository} was already gone.`);
  deps.out(KEPT);
  // Ticket 3.32 try 2 (finding E): the app's server code goes too (function, registry item and with it the server key,
  // role, log group, which may hold its visitors' data), after its secrets.
  deps.out(`Deleted ${describeAppServer(await deleteAppServer(nickname, server))}.`);
  deps.out("The app's published files stay online until the next build's deploy replaces them.");
  deps.out(`${nickname} sees step 1 after reloading the page; the next approved spec builds into a new repository.`);
  return 0;
}

export async function runParticipant(args: readonly string[], deps: ParticipantDeps): Promise<number> {
  const parsed = parseParticipantArgs(args);
  if ("error" in parsed) {
    deps.err(`${parsed.error}\n\n${USAGE}`);
    return 1;
  }
  try {
    return await reset(parsed, deps, deps.createStore(), deps.createMediaFiles(), deps.createAppSecrets(), deps.createAppServer());
  } catch (error) {
    // A GitHubProblem's message is written to be shown (step and status, or what to load in the secret).
    const reason = error instanceof GitHubProblem ? `${errorName(error)}: ${error.message.replace(/\.$/, "")}` : errorName(error);
    deps.err(`Participant reset failed: ${reason}. Check your AWS credentials (AWS_PROFILE), the region and the GitHub secret.`);
    deps.err("Run the same command again: a reset that stopped part way finishes on the next run.");
    return 1;
  }
}
