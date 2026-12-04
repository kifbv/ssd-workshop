/**
 * The builder's runner (ticket 2.8): turns one build into a commit the deployer publishes.
 *
 * 1. reads the build (nickname and participant come only from the stored record, decision "(2.6) For 2.7 to 2.9")
 *    and claims it (`building`, a new feed starting with the step `preparing`);
 * 2. preparing: reads `main`, fails the build unless it is still the commit the launcher prepared (`baseCommit`: a
 *    holder of the build's token could otherwise slip files in between the launch and this read, ticket 2.9 try 2), and
 *    downloads the repository at that commit into a fresh workspace folder;
 * 3. writing: runs the coding agent (./agent.ts) with AGENTS.md and SPEC.md, at most BUILD_AGENT_TIMEOUT_MS (20
 *    minutes since ticket 3.30); every file it writes and every page it reads with WebFetch (the host only, ticket 2.15) goes into the
 *    feed; its tokens and their cost go to the participant's usage. Ticket 3.38: then the runner's own page check (no
 *    actions, both widths, outside the agent's 12); on errors, one fix turn (the agent again, with the error list) and
 *    the check once more; errors still left are stored on the build at the hand-over (`pageErrors`), which publishes anyway;
 * 4. checking: the deploy check (../api/build/check.ts) on the workspace;
 * 5. committing: the agent's work as a few commits (./repository.ts), each in the feed with its id and message;
 * 6. deploying: stores the pushed commit on the build (`pushedCommit`, which the deployer's start condition requires)
 *    and sends `{buildId, nickname, commit}` to the deploy queue; the deployer then marks the build live or failed.
 *
 * Ticket 3.7, change builds (`kind: "change"`): the same steps on the repository's current `main` (the launcher passes its
 * commit as `baseCommit`; the template is never used), with SPEC.md replaced by the change's spec version and the
 * agent asked to edit only what the change needs (`changePrompt`, with the "What changes" list); the work is one commit
 * "Change <n>: <first line of the list>" holding the new SPEC.md (the approved text, rewritten after the agent), pushed
 * on top of `main` without force. A failure pushes nothing and sends nothing: the live app stays as it was.
 *
 * Every write is bound to the launch that started this task (`attemptId`, ticket 2.9 try 2): a second runner for the
 * same build can never claim, feed, hand over or fail it. Any failure marks the build `failed` with one plain reason
 * ("The build took too long." at the time limit), only while it is still `building` under this launch. When a feed write is refused (the build is no longer `building`: someone else marked
 * it failed), the runner stops at once (try 3): it aborts the agent, pushes no commit, sends no message, writes nothing
 * more on the build and ends with `no-build`. Logs are one JSON line per phase: the phase, its outcome, counts, the duration and an
 * error name; never a token, nickname, build id, path, spec text or error message.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { checkApp, readAppFolder } from "../api/build/check.js";
import { storedReason, storedReasons } from "../api/deploy/deploy.js";
import { ArchiveProblem, readTarGz } from "../api/deploy/tar.js";
import { DownloadProblem } from "../api/deploy/deploy.js";
import { GitHubProblem, type GitHubDeps } from "../api/github/app.js";
import { GIT_ID_PATTERN, removeEmailAddresses, SPEC_FILE, type RepositoryFile } from "../api/github/repository.js";
import { ATTEMPT_ID_PATTERN, BUILD_ID_PATTERN } from "../api/keys.js";
import { appArchiveUrl, BUILD_AGENT_TIMEOUT_MS, type ModelSetting } from "../api/settings.js";
import { errorName } from "../api/sign-in/code-request.js";
import type { TokenUsage } from "../api/types.js";
import { MAX_FIX_TURNS, buildPrompt, changePrompt, fixPrompt, type AgentRun, type CodingAgent } from "./agent.js";
import { CLOSE_WAIT_MS, MAX_PAGE_CHECKS, PAGE_CHECK_TIMEOUT_MS, type FinalPageCheck, type PageCheckLog } from "./page-check.js";
import { MAX_FEED_FETCHES, MAX_FEED_FILES, type BuildRecords, type BuildStep, type FeedEvent } from "./records.js";
import { changeCommitMessage, planChangeCommit, planCommits, pushCommits, readMain } from "./repository.js";
import { NO_TOKENS, addTokens, usageOfTokens, type AgentTokens } from "./usage.js";

/** At most this many distinct non-2xx WebFetch statuses go into the writing log line. */
export const MAX_LOGGED_FETCH_CODES = 10;

/**
 * Ticket 3.38: the runner's own page checks per build (the final check and the one after the fix turn). Its own
 * allowance: they never go through the agent's check_page budget (MAX_PAGE_CHECKS), so they are never refused by it and
 * never use it up.
 */
export const FINAL_PAGE_CHECKS = 2;
/** Ticket 3.38: time kept before the writing limit for the check after the fix turn (one check and its browser's close). */
export const FINAL_CHECK_RESERVE_MS = PAGE_CHECK_TIMEOUT_MS + CLOSE_WAIT_MS;
/**
 * Ticket 3.38 try 2: after the fix turn was stopped at its limit, the runner waits at most this long for the stopped run
 * to end (a check_page call in flight may still have Chromium open: up to its 30 s and its browser's close), so the
 * second check never runs beside it. Kept before the writing limit too, with FINAL_CHECK_RESERVE_MS.
 */
export const FIX_STOP_WAIT_MS = PAGE_CHECK_TIMEOUT_MS + CLOSE_WAIT_MS;
/** Ticket 3.38: the fix turn runs only when at least this much of the writing limit is left after the final check. */
export const FIX_TURN_MIN_MS = 3 * 60 * 1000;
/** Ticket 3.38: the fix turn runs at most this long (and stops earlier when the writing limit less the reserve comes first). */
export const FIX_TURN_MAX_MS = 5 * 60 * 1000;

/** The deploy message, exactly as the deployer reads it (decision "(2.5) Deploy message"). */
export interface DeployMessage {
  buildId: string;
  nickname: string;
  commit: string;
}

export interface DeployQueue {
  /** Sends the message; the queue is FIFO, deduplicated by the build id, grouped by the lower-cased nickname. */
  send(message: DeployMessage): Promise<void>;
}

export type BuilderPhase = "start" | BuildStep | "final-check" | "usage" | "finish";

export interface BuilderLogEntry {
  event: "builder";
  phase: BuilderPhase;
  outcome: "ok" | "no-build" | "failed" | "timeout" | "error";
  files?: number;
  /** Web fetches the agent made (ticket 2.15). */
  fetches?: number;
  /** WebFetch calls that read no page: refused by the hook, failed in the tool, or answered non-2xx. */
  fetchesRefused?: number;
  fetchesFailed?: number;
  /** The distinct non-2xx statuses those answers had (at most MAX_LOGGED_FETCH_CODES), never an address. */
  fetchCodes?: number[];
  /**
   * Ticket 3.37: check_page calls that ran (stopped ones included), the errors each finished one found (in order), calls
   * refused (over the build's limit) and checks stopped (time limit, or the browser did not start). Counts only: never
   * page text, an address, a typed value or a screenshot.
   */
  pageChecks?: number;
  pageCheckErrors?: number[];
  pageChecksRefused?: number;
  pageChecksStopped?: number;
  /**
   * Ticket 3.38 (the `final-check` line): the errors each of the runner's own checks found (in order), how many of them
   * could not run, and the fix turn: `none` (no error, or no check), `skipped` (too little time left), `ran`, `error`
   * (the agent stopped on an error) or `timeout`. The fix turn's own page checks and files use the fields above. Counts
   * only: never the error list.
   */
  finalCheckErrors?: number[];
  finalChecksStopped?: number;
  fixTurn?: "none" | "skipped" | "ran" | "error" | "timeout";
  commits?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  error?: string;
  durationMs: number;
}

export interface RunnerDeps {
  records: BuildRecords;
  /** GitHub calls (fetch, clock, log, retries' sleep). */
  github: GitHubDeps;
  /** Downloads a tarball (size-capped, ../api/deploy/github.ts). */
  download: (url: string) => Promise<Uint8Array>;
  agent: CodingAgent;
  queue: DeployQueue;
  /** A new empty folder for the workspace. */
  makeWorkspace: () => Promise<string>;
  removeWorkspace: (path: string) => Promise<void>;
  model: ModelSetting;
  now: () => Date;
  log: (entry: BuilderLogEntry) => void;
  /**
   * Default BUILD_AGENT_TIMEOUT_MS, from the start of the writing step. Ticket 3.38: the fix turn and the check after it
   * also end before it (the fix turn stops FIX_STOP_WAIT_MS + FINAL_CHECK_RESERVE_MS before it); only the first final check, after an agent
   * that stopped just before the limit, may end up to FINAL_CHECK_RESERVE_MS after it.
   */
  agentTimeoutMs?: number;
  /**
   * Ticket 3.38: the runner's own look at the finished app (./page-check.ts `finalPageCheck`: no actions, the edit link,
   * both widths): the error count and list, or undefined when it could not run. Without it (tests of other parts, the
   * build eval) there is no final check.
   */
  pageCheck?: (workspace: string) => Promise<FinalPageCheck | undefined>;
}

export interface BuildJob {
  buildId: string;
  /** The build's one-repository GitHub token (ticket 2.6's `builderToken`, minted by the launcher). */
  token: string;
  /** The commit the launcher prepared (`prepareRepository`'s answer): the build starts from it or not at all. */
  baseCommit: string;
  /** The launch this task belongs to (the launcher's claim stored it on the build). */
  attemptId: string;
}

/**
 * The job from the task's environment (ticket 2.9 sets it): `BUILD_ID`, `BUILDER_GITHUB_TOKEN`, `BUILDER_BASE_COMMIT`
 * and `BUILDER_ATTEMPT_ID`. The token is removed from `env` as soon as it is read. An error names the variable only.
 */
export function jobFromEnvironment(env: Record<string, string | undefined>): BuildJob | { error: string } {
  const buildId = env.BUILD_ID;
  const token = env.BUILDER_GITHUB_TOKEN;
  delete env.BUILDER_GITHUB_TOKEN;
  const baseCommit = env.BUILDER_BASE_COMMIT;
  const attemptId = env.BUILDER_ATTEMPT_ID;
  if (buildId === undefined || !BUILD_ID_PATTERN.test(buildId)) return { error: "BUILD_ID is missing or not a build id" };
  if (token === undefined || token.trim() === "") return { error: "BUILDER_GITHUB_TOKEN is missing" };
  if (baseCommit === undefined || !GIT_ID_PATTERN.test(baseCommit)) return { error: "BUILDER_BASE_COMMIT is missing or not a commit id" };
  if (attemptId === undefined || !ATTEMPT_ID_PATTERN.test(attemptId)) return { error: "BUILDER_ATTEMPT_ID is missing or not an attempt id" };
  return { buildId, token: token.trim(), baseCommit, attemptId };
}

/** `handed-over`: the deployer has the commit; `failed`: the build was marked failed; `no-build`: nothing to do. */
export type BuildOutcome = "handed-over" | "failed" | "no-build";

export const TIME_UP_REASON = "The build took too long.";
export const AGENT_FAILED_REASON = "The AI could not finish building the app this time.";
export const NOTHING_CHANGED_REASON = "The AI did not change the app, so there was nothing to publish.";
export const NOT_PLAIN_FILES_REASON = "The app's repository holds something other than plain files and folders, so it was not built.";
export const HAND_OVER_REASON = "The finished app could not be handed to the publishing step.";
export const SERVICE_REASON = "The build stopped because of a problem on the workshop's side.";
export const MAIN_MOVED_REASON = "The app's repository changed after the build was started, so it was not built. Your facilitator can restart it.";

/** A feed write was refused: the build is no longer `building` (someone else finished it). The runner stops. */
class BuildGone extends Error {
  constructor() {
    super("build gone");
    this.name = "BuildGone";
  }
}

/** A failure with a plain reason for the build record. */
class BuildFailure extends Error {
  constructor(readonly reasons: string[]) {
    super("build failed");
    this.name = "BuildFailure";
  }
}

/** The build's reason for an error: plain text only (a GitHub step and status, a download's reason), never a message from elsewhere. */
function reasonsFor(error: unknown): string[] {
  if (error instanceof BuildFailure) return error.reasons;
  if (error instanceof GitHubProblem) return [storedReason(`GitHub: ${error.message}`)];
  if (error instanceof DownloadProblem || error instanceof ArchiveProblem) return [storedReason(error.reason)];
  return [SERVICE_REASON];
}

/** How many times the deploy message is sent before the build is marked failed. */
const SEND_TRIES = 3;

/** A feed path: control characters as `?`, email-shaped text removed, at most 500 characters. */
const feedPath = (path: string): string => storedReason(removeEmailAddresses(path));

/** Writes the repository's files into the workspace (folders made as needed). */
async function writeWorkspace(workspace: string, files: readonly RepositoryFile[]): Promise<void> {
  for (const file of files) {
    const target = join(workspace, ...file.path.split("/"));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file.bytes);
  }
}

export async function runBuild(job: BuildJob, deps: RunnerDeps): Promise<BuildOutcome> {
  const started = deps.now().getTime();
  let phaseStarted = started;
  const nowIso = (): string => deps.now().toISOString();
  const log = (phase: BuilderPhase, outcome: BuilderLogEntry["outcome"], extra: Partial<BuilderLogEntry> = {}): void => {
    const now = deps.now().getTime();
    deps.log({ event: "builder", phase, outcome, ...extra, durationMs: Math.max(0, now - phaseStarted) });
    phaseStarted = now;
  };
  const step = (name: BuildStep): FeedEvent => ({ kind: "step", step: name, at: nowIso() });

  let build;
  try {
    build = await deps.records.read(job.buildId);
  } catch (error) {
    log("start", "error", { error: errorName(error) });
    // Deliberately no cause: only the error's name is ever printed.
    // eslint-disable-next-line preserve-caught-error
    throw new Error("build failed");
  }
  if (build === undefined || (build.status !== "queued" && build.status !== "building")) {
    log("start", "no-build");
    return "no-build";
  }
  const { nickname, participantId } = build;
  // Ticket 3.7: a change build edits the live app with the input the launcher copied onto the build.
  const change = build.kind === "change" ? build.change : undefined;
  if (!(await deps.records.claim(job.buildId, job.attemptId, nickname, step("preparing"), nowIso()))) {
    log("start", "no-build");
    return "no-build";
  }
  log("start", "ok");

  // Feed writes run one after the other, in order. A refused one (the build is no longer `building`) rejects with
  // BuildGone, and the run stops: nothing more is written, pushed or sent.
  let feedQueue: Promise<unknown> = Promise.resolve();
  const feed = (...events: FeedEvent[]): Promise<void> => {
    const next = feedQueue.then(() => deps.records.addFeed(job.buildId, job.attemptId, events, nowIso()));
    feedQueue = next.catch(() => undefined);
    return next.then((written) => {
      if (!written) throw new BuildGone();
    });
  };

  let workspace: string | undefined;
  let phase: BuilderPhase = "preparing";
  try {
    // preparing
    // A change build without its whole input (number, spec, list) is not built.
    if (build.kind === "change" && change === undefined) throw new BuildFailure([SERVICE_REASON]);
    workspace = await deps.makeWorkspace();
    // Only the commit the launcher prepared: a `main` that moved since (someone holding the token pushed) is not built.
    const head = await readMain(deps.github, job.token, nickname);
    if (head !== job.baseCommit) throw new BuildFailure([MAIN_MOVED_REASON]);
    const entries = readTarGz(await deps.download(appArchiveUrl(nickname, job.baseCommit)));
    if (entries.some((entry) => entry.kind !== "file" && entry.kind !== "dir")) throw new BuildFailure([NOT_PLAIN_FILES_REASON]);
    const base: RepositoryFile[] = entries.filter((entry) => entry.kind === "file").map((entry) => ({ path: entry.path, bytes: entry.bytes }));
    await writeWorkspace(workspace, base);
    // Ticket 3.7: the change's spec version replaces SPEC.md (email-shaped text removed, as in every published SPEC.md).
    // The agent edits the app as it is on `main`; the template is not used.
    const changeSpec = change === undefined ? undefined : new TextEncoder().encode(removeEmailAddresses(change.spec));
    if (changeSpec !== undefined) await writeFile(join(workspace, SPEC_FILE), changeSpec);
    log("preparing", "ok", { files: base.length });

    // writing
    phase = "writing";
    await feed(step("writing"));
    const writingStarted = deps.now().getTime();
    const written = new Set<string>();
    // Web fetches fed so far, across the first run and the fix turn (MAX_FEED_FETCHES).
    let fedFetches = 0;
    const fileWrites: Promise<void>[] = [];
    let tokens: AgentTokens = NO_TOKENS;
    // Ticket 3.38: the fix turn's tokens, charged with the first run's.
    let fixTokens: AgentTokens = NO_TOKENS;
    // The agent run in progress: the first run's, then the fix turn's own (ticket 3.38).
    let controller = new AbortController();
    const limit = deps.agentTimeoutMs ?? BUILD_AGENT_TIMEOUT_MS;
    let timedOut = false;
    // Set when a file event is refused (the build was finished elsewhere): the agent is aborted and not waited for.
    let gone = false;
    let stopGone: (() => void) | undefined;
    const goneNow = new Promise<"gone">((resolve) => {
      stopGone = () => resolve("gone");
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeUp = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        resolve("timeout");
      }, limit);
    });
    // A file or fetch event while the agent works: a refused write (the build was finished elsewhere) stops the run.
    const feedDuringWriting = (event: FeedEvent): Promise<void> =>
      feed(event).catch((error: unknown) => {
        if (!(error instanceof BuildGone)) {
          // The build goes on without this event in its feed: say so (error name only, no path or host).
          log("writing", "error", { error: errorName(error) });
          return;
        }
        gone = true;
        controller.abort();
        stopGone?.();
      });
    const ws = workspace;
    /** What one agent run did, for its log line (counts only). */
    interface RunCounts {
      files: number;
      fetches: number;
      fetchesRefused: number;
      fetchesFailed: number;
      fetchCodes: Set<number>;
      pageCheckErrors: number[];
      pageChecksRefused: number;
      pageChecksStopped: number;
    }
    const newCounts = (): RunCounts => ({ files: 0, fetches: 0, fetchesRefused: 0, fetchesFailed: 0, fetchCodes: new Set(), pageCheckErrors: [], pageChecksRefused: 0, pageChecksStopped: 0 });
    const countsLog = (counts: RunCounts): Partial<BuilderLogEntry> => ({
      files: counts.files,
      fetches: counts.fetches,
      fetchesRefused: counts.fetchesRefused,
      fetchesFailed: counts.fetchesFailed,
      fetchCodes: [...counts.fetchCodes].sort((a, b) => a - b),
      pageChecks: counts.pageCheckErrors.length + counts.pageChecksStopped,
      pageCheckErrors: [...counts.pageCheckErrors],
      pageChecksRefused: counts.pageChecksRefused,
      pageChecksStopped: counts.pageChecksStopped,
    });
    /** The callbacks of one agent run: its files and fetches go into the feed, the rest into its counts. */
    const runCallbacks = (signal: AbortSignal, counts: RunCounts): Pick<AgentRun, "onFileWritten" | "onWebFetch" | "onWebFetchMiss" | "onPageCheck"> => ({
      onFileWritten: (path) => {
        if (written.has(path) || written.size >= MAX_FEED_FILES || signal.aborted) return;
        written.add(path);
        counts.files += 1;
        fileWrites.push(feedDuringWriting({ kind: "file", path: feedPath(path), at: nowIso() }));
      },
      onWebFetch: (host) => {
        if (signal.aborted) return;
        counts.fetches += 1;
        fedFetches += 1;
        if (fedFetches > MAX_FEED_FETCHES) return;
        fileWrites.push(feedDuringWriting({ kind: "fetch", host: feedPath(host), at: nowIso() }));
      },
      onWebFetchMiss: (miss) => {
        if (miss === "refused") counts.fetchesRefused += 1;
        else counts.fetchesFailed += 1;
        if (typeof miss === "number" && counts.fetchCodes.size < MAX_LOGGED_FETCH_CODES) counts.fetchCodes.add(miss);
      },
      onPageCheck: (entry: PageCheckLog) => {
        if (entry.outcome === "done") counts.pageCheckErrors.push(entry.errors);
        else if (entry.outcome === "refused") counts.pageChecksRefused += 1;
        else counts.pageChecksStopped += 1;
      },
    });
    const firstCounts = newCounts();
    // The tokens spent are charged even when something below throws (3.37 try 3): `recordUsage` runs once, in the
    // finally at the latest. A runner killed outright (out of memory) still charges nothing (decisions.md, left open).
    // Ticket 3.38: the fix turn's tokens are added to the first run's.
    let usageRecorded = false;
    const recordUsage = async (): Promise<void> => {
      if (usageRecorded) return;
      usageRecorded = true;
      const usage: TokenUsage = usageOfTokens(addTokens(tokens, fixTokens), deps.model.price);
      try {
        await deps.records.addUsage(participantId, usage, nowIso());
        log("usage", "ok", { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, costUsd: usage.costUsd });
      } catch (error) {
        log("usage", "error", { error: errorName(error), inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, costUsd: usage.costUsd });
      }
    };

    /**
     * Ticket 3.38: the runner's final check (`deps.pageCheck`: no actions, both widths), outside the agent's check_page
     * budget (at most FINAL_PAGE_CHECKS per build). No error, or no check: nothing more. Errors: one fix turn (a new
     * agent run with the error list, at most MAX_FIX_TURNS turns, the check_page calls the first run left of the build's
     * MAX_PAGE_CHECKS, FIX_TURN_MAX_MS and never past the writing limit less FIX_STOP_WAIT_MS and FINAL_CHECK_RESERVE_MS; skipped when less
     * than FIX_TURN_MIN_MS of the limit is left), then the check once more. Answers the errors left (the second check's
     * count; the first one's when the fix turn was skipped or the second check could not run), or undefined when none
     * are left or the first check could not run.
     */
    const finalCheck = async (check: (workspace: string) => Promise<FinalPageCheck | undefined>): Promise<number | undefined> => {
      const finalCheckErrors: number[] = [];
      let finalChecksStopped = 0;
      let fixTurn: NonNullable<BuilderLogEntry["fixTurn"]> = "none";
      const fixCounts = newCounts();
      const look = async (): Promise<FinalPageCheck | undefined> => {
        const found = await check(ws);
        if (found === undefined) finalChecksStopped += 1;
        else finalCheckErrors.push(found.errors);
        return found;
      };
      const first = await look();
      let left = first?.errors;
      if (first !== undefined && first.errors > 0) {
        const timeLeft = writingStarted + limit - deps.now().getTime();
        if (timeLeft < FIX_TURN_MIN_MS) fixTurn = "skipped";
        else {
          const fixController = new AbortController();
          controller = fixController;
          let fixTimedOut = false;
          let fixTimer: ReturnType<typeof setTimeout> | undefined;
          const fixTimeUp = new Promise<"timeout">((resolve) => {
            fixTimer = setTimeout(() => {
              fixTimedOut = true;
              fixController.abort();
              resolve("timeout");
            }, Math.min(FIX_TURN_MAX_MS, timeLeft - FIX_STOP_WAIT_MS - FINAL_CHECK_RESERVE_MS));
          });
          // The agent's check_page budget is per build: the fix turn gets what the first run left of it.
          const usedChecks = firstCounts.pageCheckErrors.length + firstCounts.pageChecksStopped;
          let fixResult: Awaited<ReturnType<CodingAgent["run"]>> | "timeout" | "gone";
          // The fix run itself, kept: after a stop, the runner waits for it (bounded) before the second check.
          const fixRun = deps.agent
            .run({
              workspace: ws,
              prompt: fixPrompt(ws, first.list),
              modelId: deps.model.modelId,
              signal: fixController.signal,
              maxTurns: MAX_FIX_TURNS,
              maxPageChecks: Math.max(0, MAX_PAGE_CHECKS - usedChecks),
              ...runCallbacks(fixController.signal, fixCounts),
              onTokens: (total) => {
                fixTokens = total;
              },
            })
            .then(
              (outcome) => outcome,
              () => ({ outcome: "error" as const, tokens: fixTokens }),
            );
          try {
            fixResult = await Promise.race([fixRun, fixTimeUp, goneNow]);
          } finally {
            clearTimeout(fixTimer);
          }
          if (fixResult !== "timeout" && fixResult !== "gone") fixTokens = fixResult.tokens;
          fixTurn = fixTimedOut ? "timeout" : fixResult === "timeout" || fixResult === "gone" || fixResult.outcome !== "done" ? "error" : "ran";
          // Try 2 (checker 2): a stopped run may still hold a check_page browser; it ends once its checks are closed
          // (ClaudeAgent waits for them), and the second check waits for that, at most FIX_STOP_WAIT_MS.
          if (fixTimedOut) {
            let stopTimer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
              fixRun,
              new Promise<void>((resolve) => {
                stopTimer = setTimeout(resolve, FIX_STOP_WAIT_MS);
              }),
            ]);
            clearTimeout(stopTimer);
          }
          await Promise.all(fileWrites);
          // Whatever the fix turn's outcome, the app is checked again and published (Franck's answer 3).
          if (!gone) {
            const second = await look();
            if (second !== undefined) left = second.errors;
          }
        }
      }
      if (!gone) log("final-check", "ok", { ...countsLog(fixCounts), finalCheckErrors, finalChecksStopped, fixTurn });
      return left === undefined || left === 0 ? undefined : left;
    };

    let pageErrors: number | undefined;
    let result: Awaited<ReturnType<CodingAgent["run"]>> | "timeout" | "gone";
    try {
      const firstController = controller;
      result = await Promise.race([
        deps.agent
          .run({
            workspace: ws,
            prompt: change === undefined ? buildPrompt(ws) : changePrompt(ws, change),
            modelId: deps.model.modelId,
            signal: firstController.signal,
            ...runCallbacks(firstController.signal, firstCounts),
            onTokens: (total) => {
              tokens = total;
            },
          })
          .then(
            (outcome) => outcome,
            () => ({ outcome: "error" as const, tokens }),
          ),
        timeUp,
        goneNow,
      ]);
      clearTimeout(timer);
      if (result !== "timeout" && result !== "gone") tokens = result.tokens;
      await Promise.all(fileWrites);
      if (!gone) log("writing", timedOut ? "timeout" : result === "timeout" || result === "gone" || result.outcome !== "done" ? "error" : "ok", countsLog(firstCounts));
      if (!gone && !timedOut && result !== "timeout" && result !== "gone" && result.outcome === "done" && deps.pageCheck !== undefined) {
        pageErrors = await finalCheck(deps.pageCheck);
      }
      await recordUsage();
    } finally {
      clearTimeout(timer);
      await recordUsage();
    }
    if (gone) throw new BuildGone();
    if (timedOut) throw new BuildFailure([TIME_UP_REASON]);
    if (result === "timeout" || result === "gone" || result.outcome !== "done") throw new BuildFailure([AGENT_FAILED_REASON]);

    // checking
    phase = "checking";
    await feed(step("checking"));
    // A change commits the approved version as SPEC.md, whatever the agent did to it.
    if (changeSpec !== undefined) await writeFile(join(workspace, SPEC_FILE), changeSpec);
    const files = await readAppFolder(workspace);
    const check = checkApp(files);
    if (!check.ok) throw new BuildFailure(storedReasons(check.problems));
    const final: RepositoryFile[] = files.filter((file) => file.kind === "file").map((file) => ({ path: file.path, bytes: file.bytes }));
    const planned = change === undefined ? planCommits(base, final) : planChangeCommit(base, final, changeCommitMessage(change.number, change.whatChanges));
    if (planned.length === 0) throw new BuildFailure([NOTHING_CHANGED_REASON]);
    log("checking", "ok", { files: final.length });

    // committing
    phase = "committing";
    await feed(step("committing"));
    const pushed = await pushCommits(deps.github, job.token, nickname, job.baseCommit, planned);
    const last = pushed[pushed.length - 1];
    if (last === undefined) throw new BuildFailure([NOTHING_CHANGED_REASON]);
    await feed(...pushed.map((commit): FeedEvent => ({ kind: "commit", sha: commit.sha, message: commit.message, at: nowIso() })));
    log("committing", "ok", { commits: pushed.length });

    // deploying
    phase = "deploying";
    await feedQueue;
    if (!(await deps.records.handOver(job.buildId, job.attemptId, last.sha, [step("deploying")], nowIso(), pageErrors))) {
      log("deploying", "no-build");
      return "no-build";
    }
    let sendError: unknown;
    for (let attempt = 0; attempt < SEND_TRIES; attempt += 1) {
      try {
        await deps.queue.send({ buildId: job.buildId, nickname, commit: last.sha });
        sendError = undefined;
        break;
      } catch (error) {
        sendError = error;
      }
    }
    if (sendError !== undefined) {
      log("deploying", "error", { error: errorName(sendError) });
      throw new BuildFailure([HAND_OVER_REASON]);
    }
    log("deploying", "ok");
    phaseStarted = started;
    log("finish", "ok");
    return "handed-over";
  } catch (error) {
    await feedQueue;
    if (error instanceof BuildGone) {
      // Finished elsewhere: nothing more is written on it (a markFailed would be refused anyway).
      log(phase, "no-build");
      return "no-build";
    }
    // Reasons quote file names and lines of the app: email-shaped text is removed, as in the feed.
    const reasons = reasonsFor(error).map((reason) => storedReason(removeEmailAddresses(reason)));
    let marked: boolean;
    try {
      marked = await deps.records.markFailed(job.buildId, job.attemptId, reasons, nowIso());
    } catch (markError) {
      log(phase, "error", { error: errorName(markError) });
      // eslint-disable-next-line preserve-caught-error -- no cause, as above
      throw new Error("build failed");
    }
    log(phase, reasons[0] === TIME_UP_REASON ? "timeout" : "failed", { error: errorName(error) });
    return marked ? "failed" : "no-build";
  } finally {
    if (workspace !== undefined) await deps.removeWorkspace(workspace).catch(() => undefined);
  }
}

/**
 * Runs the task's work and then ends the process with its exit code (1 when it throws, after `onError`), so nothing
 * left running (a stray child process, an open socket) keeps the Fargate task alive after the outcome is recorded.
 */
export async function exitWhenDone(work: () => Promise<number>, exit: (code: number) => void, onError: (error: unknown) => void): Promise<void> {
  let code: number;
  try {
    code = await work();
  } catch (error) {
    onError(error);
    code = 1;
  }
  exit(code);
}
