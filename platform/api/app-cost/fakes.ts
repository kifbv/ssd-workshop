// Ticket 3.33: an in-memory stand-in for the running-cost figures (./store.ts), for tests (not bundled). It follows
// DynamoAppCostStore's conditions: a reservation adds to the app's and all apps' figure for the day only while each is
// under its cap (a missing figure is 0); `add` adds without a condition. Each call is atomic here.
import { roundUsd, type AppCostCaps, type AppCostStore, type CapRefusal } from "./meter.js";

export class FakeAppCostStore implements AppCostStore {
  caps_: AppCostCaps = { appUsd: 1, allAppsUsd: 15 };
  /** Figures by `<lower-cased nickname> <day>`. */
  readonly apps = new Map<string, number>();
  /** All apps' figure by day. */
  readonly totals = new Map<string, number>();
  /** Lost races to answer before the next reservations go through. */
  conflicts = 0;
  /** When set, `add` fails with it. */
  addFailure: Error | undefined;

  figure(nickname: string, day: string): number {
    return this.apps.get(`${nickname.toLowerCase()} ${day}`) ?? 0;
  }

  async caps(): Promise<AppCostCaps> {
    return { ...this.caps_ };
  }

  async reserve(nickname: string, day: string, usd: number, caps: AppCostCaps): Promise<"reserved" | CapRefusal | "conflict"> {
    if (this.conflicts > 0) {
      this.conflicts -= 1;
      return "conflict";
    }
    const key = `${nickname.toLowerCase()} ${day}`;
    const app = this.apps.get(key);
    const all = this.totals.get(day);
    if (app !== undefined && !(app < caps.appUsd)) return "app-limit";
    if (all !== undefined && !(all < caps.allAppsUsd)) return "workshop-limit";
    this.apps.set(key, roundUsd((app ?? 0) + usd));
    this.totals.set(day, roundUsd((all ?? 0) + usd));
    return "reserved";
  }

  async add(nickname: string, day: string, usd: number): Promise<void> {
    if (this.addFailure !== undefined) throw this.addFailure;
    const key = `${nickname.toLowerCase()} ${day}`;
    this.apps.set(key, roundUsd((this.apps.get(key) ?? 0) + usd));
    this.totals.set(day, roundUsd((this.totals.get(day) ?? 0) + usd));
  }
}
