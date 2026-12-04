// Ticket 3.32 (criterion 2): the eval's local stand-in for an app's function (./server.ts) runs server code with the
// workshop's real entry file, a stand-in key and a stand-in OpenWeather, and the eval's score needs every part of the
// criterion. The live build itself is `npm run eval -- build --example 12`.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { AppFile } from "../../api/build/check.js";
import { parseReadinessExamples, serverProblem, anyIdeaKindOf, screenNames, type ServerCheck } from "./logic.js";
import { LocalAppServer, STAND_IN_WEATHER, standInKey, standInWeatherAnswer, WEATHER_HOST } from "./server.js";

const file = (path: string, text: string): AppFile => ({ path, kind: "file", bytes: new TextEncoder().encode(text) });
const request = (path: string, query: Record<string, string> = {}) => JSON.stringify({ method: "GET", path, query, headers: {}, body: "", editor: false });

const NODE_APP = `export async function handle(request) {
  const key = process.env.WEATHER_KEY;
  console.log("calling with " + key);
  const url = "https://${WEATHER_HOST}/data/2.5/weather?units=metric&q=" + encodeURIComponent(request.query.city || "Lyon") + "&appid=" + encodeURIComponent(key);
  const answer = await fetch(url);
  if (!answer.ok) return { status: 502, body: { message: "no weather" } };
  const data = await answer.json();
  if (request.path === "/leak") return { body: { key } };
  return { body: { town: data.name, temperature: data.main.temp, sky: data.weather[0].description } };
}`;

const PYTHON_APP = `import json, os, urllib.parse, urllib.request
def handle(request):
    key = os.environ["WEATHER_KEY"]
    print("calling with " + key)
    url = "https://${WEATHER_HOST}/data/2.5/weather?" + urllib.parse.urlencode({"q": request["query"].get("city", "Lyon"), "units": "metric"})
    with urllib.request.urlopen(urllib.request.Request(url, headers={"x-api-key": key}), timeout=8) as answer:
        data = json.loads(answer.read().decode("utf-8"))
    return {"body": {"town": data["name"], "temperature": data["main"]["temp"]}}
`;

describe("the eval's local app server (ticket 3.32 criterion 2)", () => {
  it("WHEN Node.js server code reads its key and calls OpenWeather THEN the stand-in answers, and neither the answer nor the log holds the key", async () => {
    const key = standInKey();
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    const server = await LocalAppServer.create([file("index.html", "<p>x</p>"), file("server/index.mjs", NODE_APP)], key);
    if (server === undefined) throw new Error("no server");
    try {
      const answer = await server.call("ssd-workshop-app-server-eval-app", request("/weather", { city: "Lyon" }));
      expect(answer).toEqual({ kind: "ok", payload: expect.any(String) as unknown });
      expect(JSON.parse((answer as { payload: string }).payload)).toEqual({ status: 200, type: "application/json", body: JSON.stringify({ town: "Lyon", temperature: STAND_IN_WEATHER.temperature, sky: STAND_IN_WEATHER.sky }) });
      expect(server.outbound).toEqual([{ host: WEATHER_HOST, path: "/data/2.5/weather", keySent: true, status: 200 }]);
      // The entry hides the value in what the code prints and answers.
      const leak = await server.call("ssd-workshop-app-server-eval-app", request("/leak"));
      expect(JSON.stringify(leak)).not.toContain(key);
      expect(JSON.stringify(leak)).toContain("[secret WEATHER_KEY]");
      expect(server.logs.join("\n")).toContain("calling with [secret WEATHER_KEY]");
      expect(server.logs.join("\n")).not.toContain(key);
    } finally {
      await server.remove();
    }
  });

  it("WHEN Python server code sends its key in a header THEN the stand-in answers the same way", async () => {
    const key = standInKey();
    const server = await LocalAppServer.create([file("server/main.py", PYTHON_APP)], key);
    if (server === undefined) throw new Error("no server");
    try {
      expect(server.runtime).toBe("python");
      const answer = await server.call("f", request("/weather"));
      expect(answer.kind).toBe("ok");
      expect(JSON.parse(JSON.parse((answer as { payload: string }).payload).body as string)).toEqual({ town: "Lyon", temperature: STAND_IN_WEATHER.temperature });
      expect(server.outbound).toEqual([{ host: WEATHER_HOST, path: "/data/2.5/weather", keySent: true, status: 200 }]);
      expect(server.logs.join("\n")).not.toContain(key);
    } finally {
      await server.remove();
    }
  });

  it("answers only a request carrying the key, and no server folder means no local server", async () => {
    expect(standInWeatherAnswer("/data/2.5/weather", false).status).toBe(401);
    expect(standInWeatherAnswer("/data/2.5/forecast", true)).toMatchObject({ status: 200, body: { city: { name: "Lyon" } } });
    expect(await LocalAppServer.create([file("index.html", "")], standInKey())).toBeUndefined();
    const server = await LocalAppServer.create([file("server/index.mjs", "export async function handle() { await new Promise(() => {}); }")], standInKey());
    // A call that never ends is cut at 10 s, like the function's timeout.
    try {
      const started = Date.now();
      expect(await server?.call("f", request("/"))).toEqual({ kind: "failed" });
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally {
      await server?.remove();
    }
  }, 20_000);

  it("scores the case only with every part of criterion 2 met", () => {
    const good: ServerCheck = { runtime: "node", calls: 2, keySent: true, shown: true, keyIn: [], guardRefuses: true, guardPassesBuild: true, errors: [] };
    expect(serverProblem(good)).toBeUndefined();
    expect(serverProblem({ ...good, runtime: undefined })).toBe("no server code (server/index.mjs or server/main.py)");
    expect(serverProblem({ ...good, calls: 0 })).toBe("the page never called its server code");
    expect(serverProblem({ ...good, keySent: false })).toBe("the server code did not send the key to OpenWeather");
    expect(serverProblem({ ...good, shown: false })).toBe("the page does not show the weather");
    expect(serverProblem({ ...good, keyIn: ["the page", "the server code's log"] })).toBe("the key appears in: the page, the server code's log");
    expect(serverProblem({ ...good, guardRefuses: false })).toBe("the deploy check's stored-secret guard let a file holding the key through");
    expect(serverProblem({ ...good, guardPassesBuild: false })).toBe("the deploy check's stored-secret guard refuses the build itself");
  });

  it("the build file's server case names OpenWeather and the secret by name only, with a Server section", () => {
    const parsed = parseReadinessExamples(readFileSync(new URL("../../api/eval/build.json", import.meta.url), "utf8"));
    if ("error" in parsed) throw new Error(parsed.error);
    const example = parsed.find((e) => anyIdeaKindOf(e.category) === "server-weather");
    expect(example?.expected).toBe("ready");
    expect(example?.spec).toMatch(/## Server\n- Read the current weather from OpenWeather/);
    expect(example?.spec).toMatch(/## Secrets\n- WEATHER_KEY \(the key /);
    expect(screenNames(example?.spec ?? "")).toEqual(["Weather", "Towns"]);
    // Example 12 of the build suite (the eighth of build.json); ticket 3.36 added cases after it.
    expect(parsed.indexOf(example as never)).toBe(7);
  });
});
