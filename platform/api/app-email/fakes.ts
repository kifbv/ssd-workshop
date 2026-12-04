// Ticket 3.34: in-memory stand-ins for apps' emails, for tests (not bundled). Same rules as ./store.ts: the day's `sent`
// grows only while under the limit (each call is atomic, as DynamoDB's conditional ADD), events add to `bounces` or
// `complaints`, a stop is kept with its first time and reason, and a facilitator's "on" deletes it.
import type { AppEmailStore, AppMailer, OutgoingEmail } from "./email.js";
import type { EmailEventKind, EmailEventStore } from "./events.js";
import { STOP_KINDS } from "./store.js";

export class FakeAppEmailTable implements AppEmailStore, EmailEventStore {
  /** Allow-listed addresses (normalized). */
  readonly allowList = new Set<string>();
  domains: string[] = [];
  /** Stopped apps: why and since when. */
  readonly stops = new Map<string, { kind: string; since: string }>();
  /** Day figures by `<app> <day>`. */
  readonly days = new Map<string, { sent: number; bounces: number; complaints: number }>();
  /** When set, every call fails with it. */
  failure: Error | undefined;

  private check(): void {
    if (this.failure !== undefined) throw this.failure;
  }

  private day(app: string, day: string): { sent: number; bounces: number; complaints: number } {
    const key = `${app.toLowerCase()} ${day}`;
    let figure = this.days.get(key);
    if (figure === undefined) {
      figure = { sent: 0, bounces: 0, complaints: 0 };
      this.days.set(key, figure);
    }
    return figure;
  }

  async isAllowListed(address: string): Promise<boolean> {
    this.check();
    return this.allowList.has(address.trim().toLowerCase());
  }

  async companyDomains(): Promise<string[]> {
    this.check();
    return [...this.domains];
  }

  async isStopped(app: string): Promise<boolean> {
    this.check();
    return this.stops.has(app.toLowerCase());
  }

  async countEmail(app: string, day: string, limit: number): Promise<boolean> {
    this.check();
    const figure = this.day(app, day);
    if (figure.sent >= limit) return false;
    figure.sent += 1;
    return true;
  }

  async countEvent(app: string, day: string, kind: EmailEventKind): Promise<number> {
    this.check();
    const figure = this.day(app, day);
    if (kind === "bounce") return (figure.bounces += 1);
    return (figure.complaints += 1);
  }

  async stopSending(app: string, kind: EmailEventKind, nowIso: string): Promise<void> {
    this.check();
    if (!this.stops.has(app.toLowerCase())) this.stops.set(app.toLowerCase(), { kind: STOP_KINDS[kind], since: nowIso });
  }

  /** A facilitator's "Turn sending back on" (the facilitator store's `turnEmailOn`): true when the app was stopped. */
  async turnEmailOn(app: string): Promise<boolean> {
    this.check();
    return this.stops.delete(app.toLowerCase());
  }
}

/** Records every copy; `failFor` makes the send to those addresses fail. */
export class FakeMailer implements AppMailer {
  readonly sent: OutgoingEmail[] = [];
  readonly failFor = new Set<string>();

  async send(email: OutgoingEmail): Promise<void> {
    if (this.failFor.has(email.to)) {
      const error = new Error(`refused ${email.to}`);
      error.name = "MessageRejected";
      throw error;
    }
    this.sent.push({ ...email });
  }
}
