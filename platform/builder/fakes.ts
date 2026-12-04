// In-memory stand-ins for the builder's outside world (ticket 2.8), for its tests and the build eval (not bundled):
// the build record with its feed, the usage totals, the deploy queue and a scripted coding agent.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { addUsage } from "../api/conversation/model.js";
import type { BuildStatus, TokenUsage } from "../api/types.js";
import type { AgentResult, AgentRun, CodingAgent, WebFetchMiss } from "./agent.js";
import type { BuildRecords, BuildToRun, FeedEvent } from "./records.js";
import type { DeployMessage, DeployQueue } from "./runner.js";
import { NO_TOKENS, type AgentTokens } from "./usage.js";

export interface FakeBuildItem {
  nickname: string;
  participantId: string;
  status: BuildStatus;
  /** The launch this build is under (the launcher's claim, ticket 2.9 try 2). */
  attemptId?: string;
  feed?: FeedEvent[];
  pushedCommit?: string;
  failureReasons?: string[];
  finishedAt?: string;
  updatedAt?: string;
  /** Ticket 3.7: a change build, its number, and the input the launcher copied onto it. */
  kind?: "first" | "change";
  changeNumber?: number;
  changeSpec?: string;
  changeList?: string[];
  /** Ticket 3.38: errors the runner's last page check still found (stored with the hand-over, only when 1 or more). */
  pageErrors?: number;
}

/** Follows DynamoBuildRecords' conditions. */
export class FakeBuildRecords implements BuildRecords {
  readonly builds = new Map<string, FakeBuildItem>();
  /** Usage totals by participant id. */
  readonly usage = new Map<string, TokenUsage>();
  /** Every write, in order, for "what was written" checks. */
  readonly writes: { method: string; value: unknown }[] = [];

  async read(buildId: string): Promise<BuildToRun | undefined> {
    const build = this.builds.get(buildId);
    if (!build) return undefined;
    const base = { nickname: build.nickname, participantId: build.participantId, status: build.status };
    if (build.kind !== "change") return { ...base, kind: "first" };
    const { changeNumber: number, changeSpec: spec, changeList: whatChanges = [] } = build;
    const complete = number !== undefined && Number.isInteger(number) && number >= 1 && spec !== undefined && spec.trim() !== "" && whatChanges.length > 0;
    return { ...base, kind: "change", ...(complete ? { change: { number, spec, whatChanges: [...whatChanges] } } : {}) };
  }

  /** DynamoBuildRecords' THIS_ATTEMPT condition. */
  private thisAttempt(buildId: string, attemptId: string): FakeBuildItem | undefined {
    const build = this.builds.get(buildId);
    return build && build.status === "building" && build.attemptId === attemptId ? build : undefined;
  }

  async claim(buildId: string, attemptId: string, nickname: string, first: FeedEvent, nowIso: string): Promise<boolean> {
    const build = this.thisAttempt(buildId, attemptId);
    if (!build || build.nickname !== nickname || build.pushedCommit !== undefined) return false;
    const next: FakeBuildItem = { ...build, status: "building", feed: [first], updatedAt: nowIso };
    delete next.failureReasons;
    delete next.finishedAt;
    this.builds.set(buildId, next);
    this.writes.push({ method: "claim", value: first });
    return true;
  }

  async addFeed(buildId: string, attemptId: string, events: readonly FeedEvent[], nowIso: string): Promise<boolean> {
    const build = this.thisAttempt(buildId, attemptId);
    if (!build) return false;
    build.feed = [...(build.feed ?? []), ...events];
    build.updatedAt = nowIso;
    this.writes.push({ method: "addFeed", value: events });
    return true;
  }

  async handOver(buildId: string, attemptId: string, commit: string, events: readonly FeedEvent[], nowIso: string, pageErrors?: number): Promise<boolean> {
    const build = this.thisAttempt(buildId, attemptId);
    if (!build || build.pushedCommit !== undefined) return false;
    build.pushedCommit = commit;
    if (pageErrors !== undefined && Number.isInteger(pageErrors) && pageErrors >= 1) build.pageErrors = pageErrors;
    build.feed = [...(build.feed ?? []), ...events];
    build.updatedAt = nowIso;
    this.writes.push({ method: "handOver", value: { commit, events, ...(pageErrors === undefined ? {} : { pageErrors }) } });
    return true;
  }

  async markFailed(buildId: string, attemptId: string, reasons: readonly string[], nowIso: string): Promise<boolean> {
    const build = this.thisAttempt(buildId, attemptId);
    if (!build) return false;
    build.status = "failed";
    build.failureReasons = [...reasons];
    build.finishedAt = nowIso;
    build.updatedAt = nowIso;
    this.writes.push({ method: "markFailed", value: reasons });
    return true;
  }

  async addUsage(participantId: string, usage: TokenUsage): Promise<void> {
    this.usage.set(participantId, addUsage(this.usage.get(participantId), usage));
    this.writes.push({ method: "addUsage", value: usage });
  }
}

export class FakeDeployQueue implements DeployQueue {
  readonly sent: DeployMessage[] = [];
  /** Sends that fail before one succeeds. */
  failures = 0;

  async send(message: DeployMessage): Promise<void> {
    if (this.failures > 0) {
      this.failures -= 1;
      throw Object.assign(new Error("queue is down"), { name: "ServiceUnavailable" });
    }
    this.sent.push({ ...message });
  }
}

/**
 * One step of a scripted agent: write a file (relative path), read a page with WebFetch (its host), spend tokens, wait
 * until aborted, or run `call` or `withRun` (a test's hook).
 */
export type AgentStep =
  | { write: string; content: string }
  | { fetch: string }
  | { miss: WebFetchMiss }
  | { tokens: AgentTokens }
  | { hang: true }
  | { fail: true }
  | { call: () => void | Promise<void> }
  // Ticket 3.37: a step that uses the run itself (its workspace and callbacks), such as a real check_page call.
  | { withRun: (run: AgentRun) => void | Promise<void> };

/** A coding agent that follows a script, writing into the workspace as the real one would. */
export class FakeAgent implements CodingAgent {
  readonly runs: AgentRun[] = [];

  /**
   * The script of the first run (a test may add steps that need its fakes) and, ticket 3.38, those of later runs (the
   * fix turn): run n + 2 follows `later[n]`, or does nothing when there is none.
   */
  constructor(
    readonly script: AgentStep[],
    readonly later: AgentStep[][] = [],
  ) {}

  async run(run: AgentRun): Promise<AgentResult> {
    this.runs.push(run);
    let tokens = NO_TOKENS;
    const script = this.runs.length === 1 ? this.script : (this.later[this.runs.length - 2] ?? []);
    for (const step of script) {
      if ("write" in step) {
        const target = join(run.workspace, ...step.write.split("/"));
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, step.content);
        run.onFileWritten(step.write);
      } else if ("fetch" in step) {
        run.onWebFetch(step.fetch);
      } else if ("miss" in step) {
        run.onWebFetchMiss(step.miss);
      } else if ("tokens" in step) {
        tokens = step.tokens;
        run.onTokens(tokens);
      } else if ("call" in step) {
        await step.call();
      } else if ("withRun" in step) {
        await step.withRun(run);
      } else if ("hang" in step) {
        await new Promise<void>((resolve) => {
          if (run.signal.aborted) resolve();
          run.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { outcome: "error", tokens };
      } else {
        return { outcome: "error", tokens };
      }
    }
    return { outcome: "done", tokens };
  }
}
