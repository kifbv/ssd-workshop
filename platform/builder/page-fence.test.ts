// Ticket 3.37: which addresses a page opened by check_page may reach (https on the public internet only).
import { describe, expect, it } from "vitest";
import { fenceRequest, fetchThroughFence, isPublicAddress } from "./page-fence.js";

const PUBLIC = async (): Promise<string[]> => ["151.101.1.229"];
const allow = { allow: true };

describe("the page check's network fence (ticket 3.37)", () => {
  it("allows an https address whose name resolves to public addresses only", async () => {
    expect(await fenceRequest("https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js", { resolve: PUBLIC })).toEqual(allow);
    expect(await fenceRequest("wss://echo.websocket.org/", { resolve: PUBLIC })).toEqual(allow);
    expect(await fenceRequest("https://8.8.8.8/", { resolve: PUBLIC })).toEqual(allow);
    expect(await fenceRequest("https://[2606:4700::1111]/", { resolve: PUBLIC })).toEqual(allow);
  });

  it("refuses every http: (and other non-https) address, public or not", async () => {
    for (const url of ["http://example.com/x.js", "http://api.open-meteo.com/v1/forecast", "ws://echo.websocket.org/", "ftp://example.com/", "file:///etc/passwd", "chrome://version"]) {
      const decision = await fenceRequest(url, { resolve: PUBLIC });
      expect(decision.allow, url).toBe(false);
    }
  });

  it("refuses loopback, private, shared, link-local (task metadata) and reserved addresses in every notation", async () => {
    for (const url of [
      "https://127.0.0.1/",
      "https://127.1/",
      "https://0x7f000001/",
      "https://2130706433/",
      "https://0177.0.0.1/",
      "https://localhost/",
      "https://LOCALHOST./",
      "https://app.localhost/",
      "https://0.0.0.0/",
      "https://10.0.0.8/",
      "https://172.16.0.1/",
      "https://172.31.255.254/",
      "https://192.168.1.1/",
      "https://100.64.0.1/",
      "https://169.254.169.254/latest/meta-data/",
      "https://169.254.170.2/v2/credentials",
      "https://[::1]/",
      "https://[::]/",
      "https://[::ffff:127.0.0.1]/",
      "https://[::ffff:a9fe:a9fe]/",
      "https://[fd00::1]/",
      "https://[fe80::1]/",
      "https://[64:ff9b::a9fe:a9fe]/",
      "https://[2002:7f00:1::]/",
      "https://224.0.0.1/",
      "https://metadata.google.internal/",
      "https://printer/",
    ]) {
      const decision = await fenceRequest(url, { resolve: PUBLIC });
      expect(decision.allow, url).toBe(false);
    }
  });

  it("refuses a name that resolves to a private or loopback address (checked by DNS before the request goes out)", async () => {
    const rebinding = async (host: string): Promise<string[]> => (host === "evil.example.org" ? ["93.184.216.34", "127.0.0.1"] : ["93.184.216.34"]);
    expect((await fenceRequest("https://evil.example.org/", { resolve: rebinding })).allow).toBe(false);
    expect(await fenceRequest("https://good.example.org/", { resolve: rebinding })).toEqual(allow);
    const metadata = async (): Promise<string[]> => ["169.254.170.2"];
    expect((await fenceRequest("https://creds.example.org/", { resolve: metadata })).allow).toBe(false);
  });

  it("refuses a name that does not resolve here, or resolves to nothing (try 2, finding F2)", async () => {
    const none = async (): Promise<string[]> => {
      throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    };
    expect(await fenceRequest("https://no-such-host.example.org/", { resolve: none })).toEqual({ allow: false, reason: "refused by the check: the address does not resolve" });
    expect(await fenceRequest("https://empty.example.org/", { resolve: async () => [] })).toEqual({ allow: false, reason: "refused by the check: the address does not resolve" });
  });

  it("refuses the Bedrock proxy's port on any host, and gives a short reason without the address", async () => {
    const decision = await fenceRequest("https://cdn.example.org:4567/x", { resolve: PUBLIC, blockedPorts: [4567] });
    expect(decision.allow).toBe(false);
    if (!decision.allow) expect(decision.reason).not.toContain("cdn.example.org");
  });

  it("knows public from non-public addresses", () => {
    for (const ip of ["8.8.8.8", "151.101.1.229", "2606:4700::1111", "2a00:1450:4001:80b::200e"]) expect(isPublicAddress(ip), ip).toBe(true);
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.0.1", "169.254.169.254", "100.100.100.100", "0.0.0.0", "255.255.255.255", "::1", "::", "fc00::1", "fe80::1", "::ffff:8.8.8.8", "2001:db8::1", "ff02::1", "not an ip"]) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
  });
});

describe("redirects through the fence (ticket 3.37: Chromium follows a redirect without asking the route again)", () => {
  const answers = (map: Record<string, { status: number; location?: string }>) => {
    const asked: string[] = [];
    const fetchOnce = async (url: string, method: string) => {
      asked.push(`${method} ${url}`);
      const found = map[url] ?? { status: 404 };
      return { status: found.status, location: found.location };
    };
    return { asked, fetchOnce };
  };

  it("follows a redirect to another public https address and gives the final answer", async () => {
    const { asked, fetchOnce } = answers({ "https://a.example.org/x": { status: 302, location: "https://b.example.org/y" }, "https://b.example.org/y": { status: 200 } });
    const result = await fetchThroughFence("https://a.example.org/x", "GET", fetchOnce, { resolve: PUBLIC });
    expect(result).toEqual({ answer: { status: 200, location: undefined } });
    expect(asked).toEqual(["GET https://a.example.org/x", "GET https://b.example.org/y"]);
  });

  it("refuses a redirect to loopback, the task metadata address or http:, without asking it", async () => {
    for (const target of ["http://127.0.0.1:8080/", "https://169.254.170.2/v2/credentials", "http://example.org/", "/../relative-is-fine-but-then-http"]) {
      const location = target.startsWith("/") ? "http://10.0.0.1/" : target;
      const { asked, fetchOnce } = answers({ "https://a.example.org/x": { status: 301, location } });
      const result = await fetchThroughFence("https://a.example.org/x", "GET", fetchOnce, { resolve: PUBLIC });
      expect("refused" in result, location).toBe(true);
      expect(asked).toEqual(["GET https://a.example.org/x"]);
    }
  });

  it("stops after 5 redirects and turns a 303 into a GET", async () => {
    const loop = answers({ "https://a.example.org/x": { status: 302, location: "https://a.example.org/x" } });
    expect("refused" in (await fetchThroughFence("https://a.example.org/x", "GET", loop.fetchOnce, { resolve: PUBLIC }))).toBe(true);
    expect(loop.asked).toHaveLength(6);
    const post = answers({ "https://a.example.org/form": { status: 303, location: "/done" }, "https://a.example.org/done": { status: 200 } });
    await fetchThroughFence("https://a.example.org/form", "POST", post.fetchOnce, { resolve: PUBLIC });
    expect(post.asked).toEqual(["POST https://a.example.org/form", "GET https://a.example.org/done"]);
  });
});
