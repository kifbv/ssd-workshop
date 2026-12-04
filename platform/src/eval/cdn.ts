// Ticket 3.30: the build eval's stand-in for the CDNs and map tiles an app loads. A cloud session's network policy refuses
// the CDNs' hosts (cdn.jsdelivr.net, unpkg.com, cdnjs.cloudflare.com) and OpenStreetMap's tiles, while the npm registry
// answers: the eval serves a CDN address from the same npm package's published files (the files jsDelivr and unpkg serve
// for `/npm/<package>@<version>/<path>` and `/<package>@<version>/<path>`; cdnjs by the file's name in the package), and
// every tile from one generated PNG. The page still asks the CDN's own https address, so the apps' CSP judges the real
// request; only the answer is local. Nothing here runs in the workshop itself.
import { Agent, get, type AgentOptions } from "node:https";
import { deflateSync } from "node:zlib";
import type { AppFile } from "../../api/build/check.js";
import { readTarGz } from "../../api/deploy/tar.js";

/** The CDN hosts the stand-in answers for. */
export const CDN_HOSTS = ["cdn.jsdelivr.net", "unpkg.com", "cdnjs.cloudflare.com"] as const;
/** Map tile hosts answered with the stand-in tile (OpenStreetMap, its old a/b/c subdomains, Carto, OpenTopoMap). */
export const TILE_HOST = /^(?:[abc]\.)?tile\.openstreetmap\.org$|^(?:[a-d]\.)?basemaps\.cartocdn\.com$|^(?:[abc]\.)?tile\.opentopomap\.org$/;

/** A CDN address read as an npm package request: the package's name, the version or range asked, and the file's path. */
export interface PackageRequest {
  name: string;
  /** "" when none was given (the latest). */
  version: string;
  /** The file's path inside the package ("" for the package's main file). */
  path: string;
  /** cdnjs: the path is matched against the end of the package's file paths, as cdnjs lays files out its own way. */
  bySuffix: boolean;
}

const NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

/** The npm package request a CDN address stands for, or undefined (another host, or an address it cannot read). */
export function packageRequest(address: string): PackageRequest | undefined {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  const parts = url.pathname.split("/").filter((part) => part !== "").map(decodeURIComponent);
  if (url.hostname === "cdnjs.cloudflare.com") {
    // /ajax/libs/<library>/<version>/<file path>
    if (parts[0] !== "ajax" || parts[1] !== "libs" || parts.length < 5) return undefined;
    const name = (parts[2] ?? "").toLowerCase();
    return NAME.test(name) ? { name, version: parts[3] ?? "", path: parts.slice(4).join("/"), bySuffix: true } : undefined;
  }
  let rest: string[];
  if (url.hostname === "cdn.jsdelivr.net") {
    if (parts[0] !== "npm") return undefined;
    rest = parts.slice(1);
  } else if (url.hostname === "unpkg.com") {
    rest = parts;
  } else {
    return undefined;
  }
  const scoped = rest[0]?.startsWith("@") === true;
  const spec = scoped ? `${rest[0]}/${rest[1] ?? ""}` : (rest[0] ?? "");
  const at = spec.lastIndexOf("@");
  const name = at > 0 ? spec.slice(0, at) : spec;
  const version = at > 0 ? spec.slice(at + 1) : "";
  if (!NAME.test(name)) return undefined;
  return { name, version, path: rest.slice(scoped ? 2 : 1).join("/"), bySuffix: false };
}

/** The highest published version matching `asked`: exact, a dist-tag, a prefix ("4", "4.4") or a ^/~ range's major. */
export function pickVersion(asked: string, versions: readonly string[], tags: Record<string, string>): string | undefined {
  if (asked === "") return tags["latest"];
  if (versions.includes(asked)) return asked;
  if (tags[asked] !== undefined) return tags[asked];
  const prefix = asked.replace(/^[\^~]/, "").split(".")[0] ?? "";
  const wanted = /^[\^~]/.test(asked) ? prefix : asked.replace(/^[\^~]/, "");
  const numbers = (version: string) => version.split(/[.+-]/).map((part) => Number(part));
  const stable = versions.filter((version) => /^\d+\.\d+\.\d+$/.test(version) && (version === wanted || version.startsWith(`${wanted}.`)));
  stable.sort((a, b) => {
    const [x, y] = [numbers(a), numbers(b)];
    for (let i = 0; i < 3; i += 1) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
    return 0;
  });
  return stable.at(-1);
}

const TYPES: Record<string, string> = {
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  cjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json",
  map: "application/json",
  svg: "image/svg+xml",
  png: "image/png",
  gif: "image/gif",
  jpg: "image/jpeg",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
};
export const typeOf = (path: string): string => TYPES[path.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";

/** The package's file for a request: the path itself, with `.js` added, its folder's index.js, without `.min`, or the package's main file. */
export function fileFor(request: PackageRequest, files: readonly AppFile[], manifest: Record<string, unknown>): AppFile | undefined {
  const byPath = new Map(files.filter((file) => file.kind === "file").map((file) => [file.path, file]));
  const clean = (path: string) => path.replace(/^\.\//, "").replace(/\/$/, "");
  if (request.bySuffix) {
    return byPath.get(request.path) ?? files.find((file) => file.kind === "file" && (file.path === request.path || file.path.endsWith(`/${request.path}`)));
  }
  if (request.path !== "") {
    const path = clean(request.path);
    // jsDelivr also minifies on request: `x.min.js` is served from `x.js` when the package has no minified file.
    return byPath.get(path) ?? byPath.get(`${path}.js`) ?? byPath.get(`${path}/index.js`) ?? byPath.get(path.replace(/\.min\.(js|css)$/, ".$1"));
  }
  for (const field of ["jsdelivr", "unpkg", "browser", "main"]) {
    const value = manifest[field];
    if (typeof value !== "string") continue;
    const found = byPath.get(clean(value)) ?? byPath.get(`${clean(value)}.js`);
    if (found !== undefined) return found;
  }
  return byPath.get("index.js");
}

/** A plain PNG of `size` x `size` pixels of one light colour: the stand-in for every map tile. */
export function tilePng(size = 256): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = (crcTable[(c ^ byte) & 0xff] as number) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(size * 3, 0xe4)]);
  const pixels = deflateSync(Buffer.concat(Array.from({ length: size }, () => row)));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", pixels), chunk("IEND", Buffer.alloc(0))]);
}

/** GET over https through the session's proxy when there is one, following up to 3 redirects. */
function download(url: string, redirects = 3): Promise<{ status: number; body: Buffer }> {
  const proxied = process.env.HTTPS_PROXY || process.env.https_proxy;
  const agent = proxied ? new Agent({ proxyEnv: process.env } as AgentOptions) : undefined;
  return new Promise((resolve, reject) => {
    const request = get(url, { ...(agent === undefined ? {} : { agent }), timeout: 30_000 }, (response) => {
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      if (status >= 300 && status < 400 && location !== undefined && redirects > 0) {
        response.resume();
        resolve(download(new URL(location, url).toString(), redirects - 1));
        return;
      }
      const chunks: Buffer[] = [];
      response.on("data", (data: Buffer) => chunks.push(data));
      response.on("end", () => resolve({ status, body: Buffer.concat(chunks) }));
      response.on("error", reject);
    });
    request.on("timeout", () => request.destroy(new Error("timeout")));
    request.on("error", reject);
  });
}

/** Ticket 3.36: the most a package may unpack to in the stand-in (the deployer's 30 MB limit is for apps). */
export const MAX_PACKAGE_BYTES = 300 * 1024 * 1024;

interface Unpacked {
  files: AppFile[];
  manifest: Record<string, unknown>;
}

/** The registry's packages, unpacked once per name and version for the whole eval run. */
const packages = new Map<string, Promise<Unpacked | undefined>>();
const manifests = new Map<string, Promise<Record<string, unknown> | undefined>>();

async function registryManifest(name: string): Promise<Record<string, unknown> | undefined> {
  let pending = manifests.get(name);
  if (pending === undefined) {
    pending = download(`https://registry.npmjs.org/${name.replace("/", "%2F")}`).then(
      (answer) => (answer.status === 200 ? (JSON.parse(answer.body.toString("utf8")) as Record<string, unknown>) : undefined),
      () => undefined,
    );
    manifests.set(name, pending);
  }
  return pending;
}

async function unpacked(name: string, version: string, tarball: string): Promise<Unpacked | undefined> {
  const key = `${name}@${version}`;
  let pending = packages.get(key);
  if (pending === undefined) {
    pending = download(tarball).then(
      (answer) => {
        if (answer.status !== 200) return undefined;
        // Ticket 3.36: libraries are larger than apps (globe.gl's package unpacks to over 30 MB, three.js's ~30 MB).
        const files = readTarGz(new Uint8Array(answer.body), MAX_PACKAGE_BYTES);
        const json = files.find((file) => file.path === "package.json");
        const manifest = json === undefined ? {} : (JSON.parse(new TextDecoder().decode(json.bytes)) as Record<string, unknown>);
        return { files, manifest };
      },
      () => undefined,
    )
      // A package the stand-in cannot read (too large, not a tarball) answers 404, never a page left waiting.
      .catch(() => undefined);
    packages.set(key, pending);
  }
  return pending;
}

/** For tests: a package the stand-in answers from memory (as the latest version), without asking the registry. */
export function rememberPackage(name: string, version: string, files: AppFile[], manifest: Record<string, unknown> = {}): void {
  manifests.set(name, Promise.resolve({ "dist-tags": { latest: version }, versions: { [version]: { dist: { tarball: `memory:${name}@${version}` } } } }));
  packages.set(`${name}@${version}`, Promise.resolve({ files, manifest }));
}

/** The stand-in's answer for a CDN address: the package's file, or 404 when the package, version or file is not found. */
export async function cdnAnswer(address: string): Promise<{ status: number; contentType: string; body: Buffer }> {
  const missing = { status: 404, contentType: "text/plain", body: Buffer.from("Not found") };
  const request = packageRequest(address);
  if (request === undefined) return missing;
  const registry = await registryManifest(request.name);
  const versions = (registry?.["versions"] ?? {}) as Record<string, { dist?: { tarball?: string } }>;
  const version = pickVersion(request.version, Object.keys(versions), (registry?.["dist-tags"] ?? {}) as Record<string, string>);
  const tarball = version === undefined ? undefined : versions[version]?.dist?.tarball;
  if (version === undefined || tarball === undefined) return missing;
  const unpackedPackage = await unpacked(request.name, version, tarball);
  if (unpackedPackage === undefined) return missing;
  const file = fileFor(request, unpackedPackage.files, unpackedPackage.manifest);
  if (file === undefined) return missing;
  return { status: 200, contentType: typeOf(file.path), body: Buffer.from(file.bytes) };
}
