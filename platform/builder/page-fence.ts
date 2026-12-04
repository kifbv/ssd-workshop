/**
 * Ticket 3.37: the network fence of the builder's page check (./page-check.ts). The app's page runs in Chromium inside the
 * builder task (Franck's answer 2, phase 3e: accepted with these mitigations), so it may reach only https (and wss)
 * addresses on the public internet: never the task itself (loopback: the local Bedrock proxy), the VPC (private
 * ranges), the task metadata and credentials endpoints (169.254.169.254, 169.254.170.2) or any http: address.
 *
 * Every request of every page and frame goes through Playwright's routing (`context.route`, `routeWebSocket`), which
 * asks `fenceRequest` before letting it out. Chromium has already normalised the address (`127.1`, `0x7f000001`, `0177.0.0.1`
 * arrive as `127.0.0.1`); `new URL` here does the same again. A literal address must be public (`isPublicAddress`); a name
 * must have a dot, must not end in a local or reserved name (BLOCKED_NAME_ENDINGS, as for WebFetch) and every address it
 * resolves to here must be public.
 *
 * A name that does not resolve here is refused. What is left (docs/decisions.md, 3.37): the DNS answer checked here and
 * the one the Node-side fetch uses are two lookups, so a name whose answer changes between them (DNS rebinding) could
 * point one request at a private address. What protects the task then is that only https and wss go out, with
 * certificates checked (`ignoreHTTPSErrors: false`): the task's own services (the Bedrock proxy, the metadata and
 * credentials endpoints) speak plain HTTP and hold no certificate for the page's name, so the TLS handshake fails.
 */
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { BLOCKED_NAME_ENDINGS } from "./permissions.js";

export type FenceDecision = { allow: true } | { allow: false; reason: string };

/** The reasons the page check lists next to a refused address (never the address itself: the list names it). */
export const FENCE_REASONS = {
  notHttps: "refused by the check: only https addresses may be loaded (http: is blocked in the published app too)",
  local: "refused by the check: a local or private address (the builder's own machine and network are out of reach)",
  name: "refused by the check: a local, internal or reserved name",
  resolvesLocal: "refused by the check: its name leads to a local or private address",
  port: "refused by the check: a port used by the builder itself",
  noAddress: "refused by the check: the address does not resolve",
} as const;

/** IPv4 ranges that are not the public internet (RFC 6890 and friends). */
const IPV4_NOT_PUBLIC: readonly [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

/**
 * IPv6: only global unicast (2000::/3) counts, without the ranges that carry or stand for other addresses: Teredo and
 * other IETF special ranges (2001::/23), documentation (2001:db8::/32) and 6to4 (2002::/16). Loopback, unspecified,
 * IPv4-mapped (::ffff:0:0/96), NAT64 (64:ff9b::/96), unique local (fc00::/7), link-local (fe80::/10) and multicast are
 * all outside 2000::/3.
 */
const IPV6_GLOBAL = new BlockList();
IPV6_GLOBAL.addSubnet("2000::", 3, "ipv6");
const IPV6_SPECIAL: readonly [string, number][] = [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
];

const NOT_PUBLIC = new BlockList();
for (const [address, prefix] of IPV4_NOT_PUBLIC) NOT_PUBLIC.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of IPV6_SPECIAL) NOT_PUBLIC.addSubnet(address, prefix, "ipv6");

/** True for an IPv4 or IPv6 address on the public internet; false for anything else, text that is not an address included. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !NOT_PUBLIC.check(address, "ipv4");
  if (family === 6) return IPV6_GLOBAL.check(address, "ipv6") && !NOT_PUBLIC.check(address, "ipv6");
  return false;
}

export interface FenceOptions {
  /** Every address a name resolves to (Node's resolver in the builder task; a stand-in in tests). */
  resolve?: (host: string) => Promise<string[]>;
  /** Ports refused on any host: the local Bedrock proxy's. */
  blockedPorts?: readonly number[];
}

/** Node's resolver: every IPv4 and IPv6 address of a name. */
export const resolveAll = async (host: string): Promise<string[]> => (await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address);

const refuse = (reason: string): FenceDecision => ({ allow: false, reason });

/** Whether the page may send a request to `address` (see the module's comment). */
export async function fenceRequest(address: string, options: FenceOptions = {}): Promise<FenceDecision> {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return refuse(FENCE_REASONS.notHttps);
  }
  if (url.protocol !== "https:" && url.protocol !== "wss:") return refuse(FENCE_REASONS.notHttps);
  if (url.username !== "" || url.password !== "") return refuse(FENCE_REASONS.notHttps);
  const port = url.port === "" ? 443 : Number(url.port);
  if ((options.blockedPorts ?? []).includes(port)) return refuse(FENCE_REASONS.port);
  let host = url.hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (isIP(host) !== 0) return isPublicAddress(host) ? { allow: true } : refuse(FENCE_REASONS.local);
  if (host === "" || !host.includes(".") || BLOCKED_NAME_ENDINGS.some((ending) => host === ending || host.endsWith(`.${ending}`))) return refuse(FENCE_REASONS.name);
  let addresses: string[];
  try {
    addresses = await (options.resolve ?? resolveAll)(host);
  } catch {
    // Not resolvable here: refused (try 2, finding F2), never let through on another resolver's say.
    return refuse(FENCE_REASONS.noAddress);
  }
  if (addresses.length === 0) return refuse(FENCE_REASONS.noAddress);
  return addresses.every(isPublicAddress) ? { allow: true } : refuse(FENCE_REASONS.resolvesLocal);
}

/** At most this many redirects are followed for one request (Chromium's own limit is 20). */
export const MAX_REDIRECTS = 5;

/** One answer as the fence needs it: the status and the `location` header of a redirect. */
export interface FenceAnswer {
  status: number;
  location: string | undefined;
}

/**
 * Ticket 3.37: fetches an allowed address and follows its redirects itself, each target through `fenceRequest`. Chromium
 * follows a redirect without asking Playwright's routing again (checked in this session: a route's `fallback()` or a
 * fulfilled 3xx both let Chromium reach the target unasked), so the page check never hands a redirect to the browser:
 * `fetchOnce` asks with redirects off, and only the final answer is given to the page. 303 (and 301/302 after a POST)
 * turn into a GET, as browsers do.
 */
export async function fetchThroughFence<A extends FenceAnswer>(
  start: string,
  method: string,
  fetchOnce: (url: string, method: string) => Promise<A>,
  options: FenceOptions = {},
): Promise<{ answer: A } | { refused: string; reason: string }> {
  let url = start;
  let verb = method;
  let answer = await fetchOnce(url, verb);
  for (let hop = 0; answer.status >= 300 && answer.status < 400 && answer.location !== undefined; hop += 1) {
    if (hop >= MAX_REDIRECTS) return { refused: url, reason: `refused by the check: more than ${MAX_REDIRECTS} redirects` };
    let next: string;
    try {
      next = new URL(answer.location, url).toString();
    } catch {
      return { refused: url, reason: "refused by the check: a redirect to an address that cannot be read" };
    }
    const decision = await fenceRequest(next, options);
    if (!decision.allow) return { refused: next, reason: `${decision.reason} (a redirect)` };
    if (answer.status === 303 || ((answer.status === 301 || answer.status === 302) && verb === "POST")) verb = "GET";
    url = next;
    answer = await fetchOnce(url, verb);
  }
  return { answer };
}
