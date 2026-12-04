// In-memory stand-ins for the deployer's outside world (ticket 2.5), shared by its tests (not bundled:
// no handler imports it): the apps bucket, CloudFront and the table's build and live marker items.
import { createHash } from "node:crypto";
import type { AppObjects, AppServers, Cdn, DeployRecords, ListedObject } from "./deploy.js";
import type { ServerCode } from "../app-server/package.js";
import { fingerprintOf, type NamedFingerprint } from "../secrets/fingerprint.js";
import type { BuildStatus } from "../types.js";

export interface StoredObject {
  bytes: Uint8Array;
  contentType: string;
  cacheControl: string;
}

export class FakeAppObjects implements AppObjects {
  readonly objects = new Map<string, StoredObject>();
  /** Every key written and removed, in order. */
  readonly puts: string[] = [];
  readonly removed: string[] = [];
  /** When set, the put of this key fails. */
  failPutOf: string | undefined;

  // Like the AWS SDK, each call refuses to start once its signal is aborted.
  async put(key: string, bytes: Uint8Array, contentType: string, cacheControl: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (key === this.failPutOf) throw Object.assign(new Error("S3 is down"), { name: "ServiceUnavailable" });
    this.puts.push(key);
    this.objects.set(key, { bytes, contentType, cacheControl });
  }

  /** Like S3 for a one-part upload: each object's MD5 (its ETag). */
  async list(prefix: string, signal?: AbortSignal): Promise<ListedObject[]> {
    signal?.throwIfAborted();
    return [...this.objects]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, object]) => ({ key, md5: createHash("md5").update(object.bytes).digest("hex") }));
  }

  async remove(keys: readonly string[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    for (const key of keys) {
      this.removed.push(key);
      this.objects.delete(key);
    }
  }
}

export class FakeCdn implements Cdn {
  readonly invalidations: { paths: string[]; reference: string }[] = [];

  async invalidate(paths: readonly string[], reference: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.invalidations.push({ paths: [...paths], reference });
  }
}

export interface FakeBuild {
  /** As stored by ticket 2.7 (as the participant typed it). */
  nickname: string;
  status: BuildStatus;
  /** The commit the builder pushed (ticket 2.8); a deploy starts only for this commit. */
  pushedCommit?: string;
  updatedAt?: string;
  deployedCommit?: string;
  failureReasons?: string[];
  finishedAt?: string;
}

const deploying = (build: FakeBuild): boolean => build.status === "deploying";

export class FakeDeployRecords implements DeployRecords {
  /** Builds by id. */
  readonly builds = new Map<string, FakeBuild>();
  /** Live markers by lower-cased nickname. */
  readonly live = new Map<string, { nickname: string; liveAt: string }>();

  /** When set, markFailed fails (a table problem). */
  failMarkFailed = false;
  /** When set, markLive fails (a table problem). */
  failMarkLive = false;

  /** Like the real UpdateItem: SET the change, REMOVE the listed attributes; false when the build is missing or the condition fails. */
  private update(buildId: string, change: Partial<FakeBuild>, remove: ("failureReasons" | "deployedCommit")[] = [], condition: (build: FakeBuild) => boolean = () => true): boolean {
    const build = this.builds.get(buildId);
    if (build === undefined || !condition(build)) return false;
    const next: FakeBuild = { ...build, ...change };
    if (remove.includes("failureReasons")) delete next.failureReasons;
    if (remove.includes("deployedCommit")) delete next.deployedCommit;
    this.builds.set(buildId, next);
    return true;
  }

  async startDeploy(buildId: string, nickname: string, commit: string, nowIso: string): Promise<boolean> {
    return this.update(buildId, { status: "deploying", updatedAt: nowIso }, [], (build) =>
      build.nickname === nickname && build.pushedCommit === commit && ["queued", "building", "deploying"].includes(build.status),
    );
  }

  /** Like FINISH_CONDITION: only while the build is `deploying`. */
  async markLive(buildId: string, commit: string, nowIso: string, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    if (this.failMarkLive) throw Object.assign(new Error("table is down"), { name: "InternalServerError" });
    return this.update(buildId, { status: "live", updatedAt: nowIso, deployedCommit: commit, finishedAt: nowIso }, ["failureReasons"], deploying);
  }

  /** Like FINISH_CONDITION: only while the build is `deploying`. */
  async markFailed(buildId: string, reasons: readonly string[], nowIso: string): Promise<boolean> {
    if (this.failMarkFailed) throw Object.assign(new Error("table is down"), { name: "InternalServerError" });
    return this.update(buildId, { status: "failed", updatedAt: nowIso, failureReasons: [...reasons], finishedAt: nowIso }, ["deployedCommit"], deploying);
  }

  async markAppLive(nickname: string, nowIso: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const key = nickname.toLowerCase();
    this.live.set(key, { nickname, liveAt: this.live.get(key)?.liveAt ?? nowIso });
  }
}

/** Ticket 3.32: the app's server code and secrets' fingerprints, in memory. */
export class FakeAppServers implements AppServers {
  /** Stored secrets by lower-cased nickname: the names, and fingerprints made from stand-in values a test gives. */
  readonly secrets = new Map<string, { names: string[]; prints: NamedFingerprint[] }>();
  /** Deployed functions by lower-cased nickname. */
  readonly functions = new Map<string, { code: ServerCode; zip: Uint8Array; secretNames: string[] }>();
  readonly calls: string[] = [];
  /** When set, deploy fails (an AWS problem). */
  failDeploy = false;

  /** A test's stand-in: stores a secret's fingerprint (the fake keeps no value either). */
  storeSecret(nickname: string, name: string, value: string): void {
    const key = nickname.toLowerCase();
    const entry = this.secrets.get(key) ?? { names: [], prints: [] };
    const print = fingerprintOf(value);
    entry.names.push(name);
    if (print !== undefined) entry.prints.push({ name, ...print });
    this.secrets.set(key, entry);
  }

  async storedSecrets(nickname: string, signal?: AbortSignal): Promise<{ names: string[]; prints: NamedFingerprint[] }> {
    signal?.throwIfAborted();
    this.calls.push(`secrets ${nickname.toLowerCase()}`);
    const entry = this.secrets.get(nickname.toLowerCase());
    return { names: [...(entry?.names ?? [])], prints: [...(entry?.prints ?? [])] };
  }

  async deploy(nickname: string, code: ServerCode, zip: Uint8Array, secretNames: readonly string[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.failDeploy) throw Object.assign(new Error("Lambda is down"), { name: "ServiceException" });
    this.calls.push(`deploy ${nickname.toLowerCase()}`);
    this.functions.set(nickname.toLowerCase(), { code, zip, secretNames: [...secretNames] });
  }

  async remove(nickname: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.calls.push(`remove ${nickname.toLowerCase()}`);
    this.functions.delete(nickname.toLowerCase());
  }
}
