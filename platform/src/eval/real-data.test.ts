// Ticket 3.36: the build eval's real-data checks (./real-data.ts), as pure functions: hand-typed figure tables, the named
// source, "approximate", known globe libraries, the globe's disc and where a country shows on it, and PNG pixels.
import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { AppFile } from "../../api/build/check.js";
import { tilePng } from "./cdn.js";
import { anyIdeaKindOf, parseReadinessExamples, scoreBuild, type BuildEvalOutcome } from "./logic.js";
import {
  APPROXIMATE_WORDS,
  approximateProblem,
  dataSourceCheck,
  decodePng,
  discOf,
  figureTables,
  GLOBE_TARGETS,
  GLOBE_VIEW,
  cameraDistanceOf,
  globeLibraryScripts,
  globePoint,
  globeProblem,
  handTypedTables,
  loadedSourceProblem,
  nameShown,
  newText,
  readmeSaysApproximate,
  sourceHosts,
} from "./real-data.js";

const file = (path: string, text: string): AppFile => ({ path, kind: "file", bytes: new TextEncoder().encode(text) });
const numbers = (count: number, from = 100): string => Array.from({ length: count }, (_, i) => String(from + i * 7)).join(", ");

describe("figureTables (criterion 1: no table of more than 20 hand-typed figures)", () => {
  it("finds an object or array literal of more than 20 numbers, nested ones counted in the outermost, with its line", () => {
    const countries = Array.from({ length: 56 }, (_, i) => `  "Country ${i}": ${1000 + i},`).join("\n");
    expect(figureTables(`"use strict";\n// Population in millions\nconst population = {\n${countries}\n};\n`)).toEqual([{ line: 3, figures: 56 }]);
    const rows = Array.from({ length: 21 }, (_, i) => `{ name: "C${i}", pop: ${i + 1}.5 }`).join(",\n");
    expect(figureTables(`const rows = [\n${rows}\n];`)).toEqual([{ line: 1, figures: 21 }]);
    expect(figureTables(`show([${numbers(25)}]);`)).toEqual([{ line: 1, figures: 25 }]);
    expect(figureTables(`const a = 1;\nexport default { data: [${numbers(30)}] };`)).toEqual([{ line: 2, figures: 30 }]);
    // Hexadecimal, decimals and exponents are figures too.
    expect(figureTables(`const t = [0x1f, 1e3, .5, 2.25, ${numbers(17)}];`)).toEqual([{ line: 1, figures: 21 }]);
  });

  it("allows 20, and never counts numbers in strings, comments, template literals, regular expressions, calls, indexes or blocks", () => {
    expect(figureTables(`const small = [${numbers(20)}];`)).toEqual([]);
    expect(figureTables(`const s = "${numbers(30)}";\nconst t = '${numbers(30)}';`)).toEqual([]);
    expect(figureTables(`// [${numbers(30)}]\n/* {${numbers(30)}} */\nconst x = [1];`)).toEqual([]);
    expect(figureTables("const t = `" + numbers(30) + " ${[1, 2].length} " + numbers(30) + "`;")).toEqual([]);
    expect(figureTables(`const re = /[0-9]{2,3} ${numbers(25).replace(/,/g, "|")}/g;\nconst y = 4 / 2 / 1;`)).toEqual([]);
    expect(figureTables(`draw(${numbers(30)});`)).toEqual([]);
    expect(figureTables(`const v = rows[0][1] + rows[2][3];\n${Array.from({ length: 25 }, (_, i) => `x[${i}] = ${i};`).join("\n")}`)).toEqual([]);
    expect(figureTables(`function f() {\n${Array.from({ length: 25 }, (_, i) => `  total += ${i};`).join("\n")}\n}\nif (a) { b = 1; c = 2; }\nconst g = () => { return ${numbers(1)}; };`)).toEqual([]);
    // A long string with escapes and a division after a call do not confuse the scanner.
    expect(figureTables(`const q = "a \\" [1, 2, 3]";\nconst r = f(2) / 3;\nconst u = [${numbers(21)}];`)).toEqual([{ line: 3, figures: 21 }]);
  });

  it("reads a JSON file whose top level is an object", () => {
    expect(figureTables(`{"years": [${numbers(40)}]}`, 20, true)).toEqual([{ line: 1, figures: 40 }]);
    const flat = `{${Array.from({ length: 25 }, (_, i) => `"c${i}": ${i}`).join(", ")}}`;
    expect(figureTables(flat, 20, true)).toEqual([{ line: 1, figures: 25 }]);
    // Read as a script, a leading brace opens a block.
    expect(figureTables(flat)).toEqual([]);
  });

  it("handTypedTables looks at the app's scripts and JSON files, not workshop-data.js, the server code or other files", () => {
    const big = `const t = [${numbers(30)}];`;
    expect(
      handTypedTables([
        file("app.js", big),
        file("data/countries.json", `[${numbers(22)}]`),
        file("workshop-data.js", big),
        file("server/index.mjs", big),
        file("server/data.json", `[${numbers(22)}]`),
        file("README.md", big),
        { path: "images", kind: "directory", bytes: new Uint8Array() } as unknown as AppFile,
      ]),
    ).toEqual(["app.js line 1: 30 figures", "data/countries.json line 1: 22 figures"]);
  });
});

describe("the named source (criterion 1)", () => {
  it("sourceHosts reads the web hosts a spec names, not library names or file names", () => {
    expect(sourceHosts("Read from the World Bank's open data service (api.worldbank.org, SP.POP.TOTL) with Chart.js and globe.gl; see https://data.worldbank.org/x.")).toEqual(["api.worldbank.org", "data.worldbank.org"]);
    expect(sourceHosts("No source: approximate figures.")).toEqual([]);
  });

  const spec = "## What it does\nPopulation from api.worldbank.org while the page runs.";
  it("passes an app whose code names the source, whose page asked it and that holds no big table", () => {
    const check = dataSourceCheck([file("app.js", 'const BASE = "https://api.worldbank.org/v2/country/all/indicator/SP.POP.TOTL";')], spec, ["api.worldbank.org", "cdn.jsdelivr.net"]);
    expect(check).toEqual({ hosts: ["api.worldbank.org"], inCode: true, requested: ["api.worldbank.org"], tables: [] });
    expect(loadedSourceProblem(check)).toBeUndefined();
  });

  it("fails an app that typed the figures in, never names the source or never asked it", () => {
    const typed = dataSourceCheck([file("app.js", `const population = [${numbers(56)}];`)], spec, []);
    expect(loadedSourceProblem(typed)).toBe("the app's code never names api.worldbank.org; the page never asked api.worldbank.org while it ran; hand-typed table(s) of more than 20 figures: app.js line 1: 56 figures");
    expect(loadedSourceProblem(dataSourceCheck([file("app.js", "x")], "no host here", []))).toMatch(/^the spec names no source's web address/);
    // A subdomain of a named host counts as the source.
    expect(dataSourceCheck([file("app.js", "api.worldbank.org")], "from worldbank.org", ["api.worldbank.org"]).requested).toEqual(["api.worldbank.org"]);
  });
});

describe('"approximate" (criterion 2)', () => {
  it("knows the word in the workshop's languages and finds it in README.md", () => {
    for (const text of ["Approximate figures", "chiffres approximatifs", "cifras aproximadas", "valori approssimativi", "ungefähre Werte", "geschätzt"]) expect(APPROXIMATE_WORDS.test(text), text).toBe(true);
    expect(APPROXIMATE_WORDS.test("exact figures")).toBe(false);
    expect(readmeSaysApproximate([file("README.md", "The caffeine figures are approximate and written by hand.")])).toBe(true);
    expect(readmeSaysApproximate([file("README.md", "Caffeine figures."), file("app.js", "approximate")])).toBe(false);
  });

  it("approximateProblem names each missing label", () => {
    expect(approximateProblem({ readme: true, blocks: 2, unlabelled: [], wordShown: true, figuresExpected: true })).toBeUndefined();
    expect(approximateProblem({ readme: false, blocks: 0, unlabelled: [], wordShown: false, figuresExpected: true })).toBe(
      'README.md does not say the figures are approximate; no block of figures shown on any screen; the page never shows the word "approximate"',
    );
    expect(approximateProblem({ readme: true, blocks: 1, unlabelled: ["Espresso 30 ml 63 mg"], wordShown: true, figuresExpected: true })).toBe('figures without "approximate" next to them: "Espresso 30 ml 63 mg"');
    // The globe shows its figures one country at a time: no block needed, the word must show.
    expect(approximateProblem({ readme: true, blocks: 0, unlabelled: [], wordShown: true, figuresExpected: false })).toBeUndefined();
  });
});

describe("the globe (criterion 3)", () => {
  it("globeLibraryScripts finds known globe and map libraries in CDN script tags only", () => {
    const html = `<script src="workshop-data.js"></script>
      <script src="https://cdn.jsdelivr.net/npm/globe.gl@2.34.4/dist/globe.gl.min.js" defer></script>
      <script defer src='https://unpkg.com/topojson-client@3.1.0/dist/topojson-client.min.js'></script>
      <script src="https://cdnjs.cloudflare.com/ajax/libs/d3/7.9.0/d3.min.js" defer></script>
      <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js" defer></script>
      <script src="globe.js" defer></script>`;
    expect(globeLibraryScripts([file("index.html", html), file("app.js", '"https://unpkg.com/three@0.160.0/build/three.min.js"')])).toEqual(["d3@7.9.0", "globe.gl@2.34.4", "leaflet@1.9.4"]);
    expect(globeLibraryScripts([file("index.html", '<script src="app.js" defer></script>')])).toEqual([]);
  });

  /** A W x H picture of one background colour with a disc of another, and a few stars. */
  const picture = (width: number, height: number, disc: { x: number; y: number; r: number }): Uint8Array => {
    const rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const i = (y * width + x) * 4;
        const inside = Math.hypot(x - disc.x, y - disc.y) <= disc.r;
        const star = !inside && (x * 7 + y * 13) % 997 === 0;
        rgba.set(inside ? [30, 80, 160, 255] : star ? [250, 250, 250, 255] : [8, 8, 16, 255], i);
      }
    }
    return rgba;
  };

  it("discOf finds the globe's centre and radius, also when the disc is off-centre or cut by an edge, and nothing on a plain picture", () => {
    for (const disc of [
      { x: 250, y: 200, r: 150 },
      { x: 150, y: 260, r: 90 },
    ]) {
      const found = discOf(picture(500, 400, disc), 500, 400);
      expect(found, JSON.stringify(disc)).toBeDefined();
      expect(Math.abs((found?.x ?? 0) - disc.x)).toBeLessThanOrEqual(2);
      expect(Math.abs((found?.y ?? 0) - disc.y)).toBeLessThanOrEqual(2);
      expect(Math.abs((found?.r ?? 0) - disc.r)).toBeLessThanOrEqual(2);
    }
    // Cut at the bottom: the radius comes from the run across.
    const cut = discOf(picture(500, 300, { x: 250, y: 220, r: 120 }), 500, 300);
    expect(Math.abs((cut?.r ?? 0) - 120)).toBeLessThanOrEqual(2);
    expect(Math.abs((cut?.x ?? 0) - 250)).toBeLessThanOrEqual(2);
    // Cut at the top and the bottom: the centre is the middle of the picture's height.
    const tall = discOf(picture(500, 300, { x: 250, y: 150, r: 200 }), 500, 300);
    expect(tall).toMatchObject({ x: 250, y: 150 });
    expect(Math.abs((tall?.r ?? 0) - 200)).toBeLessThanOrEqual(1);
    expect(discOf(picture(300, 300, { x: 0, y: 0, r: 0 }), 300, 300)).toBeUndefined();
    expect(discOf(new Uint8Array(10), 100, 100)).toBeUndefined();
  });

  it("globePoint puts the view's centre at the disc's centre, east to the right, north up, and the far side nowhere", () => {
    const disc = { x: 300, y: 300, r: 200 };
    expect(globePoint(disc, GLOBE_VIEW, GLOBE_VIEW.lat, GLOBE_VIEW.lng)).toEqual({ x: 300, y: 300 });
    const east = globePoint(disc, GLOBE_VIEW, 15, 30);
    expect(east?.x).toBeGreaterThan(330);
    expect(Math.abs((east?.y ?? 0) - 300)).toBeLessThan(10);
    expect(globePoint(disc, GLOBE_VIEW, 25.5, 19)?.y).toBeLessThan(270);
    expect(globePoint(disc, GLOBE_VIEW, -15, -160)).toBeUndefined();
    // Far away the camera sees the orthographic globe: 90 degrees east is on the disc's edge.
    const edge = globePoint(disc, { lat: 0, lng: 0 }, 0, 89.999, 1e6);
    expect(Math.abs((edge?.x ?? 0) - 500)).toBeLessThan(0.01);
    // Every target is on the near side, 9 to 12 degrees from the centre or at it.
    for (const target of GLOBE_TARGETS) expect(globePoint(disc, GLOBE_VIEW, target.lat, target.lng), target.country).toBeDefined();
  });

  it("cameraDistanceOf reads a three.js camera's distance from the disc's size, kept between 1.2 and 12", () => {
    // globe.gl's default view: altitude 2.5, so 3.5 radii, in an element 650 px high.
    const r = (325 * Math.tan(Math.asin(1 / 3.5))) / Math.tan((25 * Math.PI) / 180);
    expect(cameraDistanceOf({ x: 450, y: 325, r }, 650)).toBeCloseTo(3.5, 6);
    expect(cameraDistanceOf({ x: 450, y: 325, r: 5000 }, 650)).toBe(1.2);
    expect(cameraDistanceOf({ x: 450, y: 325, r: 1 }, 650)).toBe(12);
  });

  it("nameShown counts the name after the hover against before; Sudan is not South Sudan, Niger is not Nigeria", () => {
    const pattern = (country: string) => GLOBE_TARGETS.find((t) => t.country === country)?.pattern ?? /x/;
    expect(nameShown("Flooded Earth", "Flooded Earth\nSudan: 3 % of land (approximate)", pattern("Sudan"))).toBe(true);
    expect(nameShown("Flooded Earth", "Flooded Earth\nSouth Sudan", pattern("Sudan"))).toBe(false);
    expect(nameShown("Flooded Earth", "Flooded Earth\nS. Sudan", pattern("Sudan"))).toBe(false);
    expect(nameShown("Flooded Earth", "Nigeria", pattern("Niger"))).toBe(false);
    expect(nameShown("Niger is listed", "Niger is listed\nNiger", pattern("Niger"))).toBe(true);
    expect(nameShown("Niger is listed", "Niger is listed", pattern("Niger"))).toBe(false);
    expect(newText("Flooded Earth\nWarming: 2 °C", "Flooded Earth\nWarming: 2 °C\nLibya\n12 % (approximate)")).toBe("Libya / 12 % (approximate)");
  });

  it("globeProblem passes 3 of 4 names and fails a mirrored globe, a missing library or globe", () => {
    const hovers = (shown: boolean[]) => GLOBE_TARGETS.map((t, i) => ({ country: t.country, shown: shown[i] ?? false, saw: shown[i] ? t.country : "Niger" }));
    const base = { libraries: ["globe.gl@2.34.4"], loadedScripts: ["cdn.jsdelivr.net/npm/globe.gl@2.34.4/dist/globe.gl.min.js"], failedScripts: [], globe: true, errors: [] };
    expect(globeProblem({ ...base, hovers: hovers([true, true, true, true]) })).toBeUndefined();
    expect(globeProblem({ ...base, hovers: hovers([true, false, true, true]) })).toBeUndefined();
    expect(globeProblem({ ...base, hovers: hovers([true, false, false, true]) })).toBe('hovering named 2 of 4 countries: Sudan (saw "Niger"), Niger (saw "Niger")');
    expect(globeProblem({ ...base, libraries: [], globe: false, hovers: [] })).toBe("no globe or map library loaded with a script tag from a CDN; no globe found (a canvas or svg showing a round globe on a plain background)");
  });
});

describe("decodePng", () => {
  it("reads the stand-in tile (RGB) and an RGBA picture with every filter", () => {
    const tile = decodePng(tilePng(16));
    expect([tile.width, tile.height]).toEqual([16, 16]);
    expect(Array.from(tile.rgba.slice(0, 8))).toEqual([0xe4, 0xe4, 0xe4, 255, 0xe4, 0xe4, 0xe4, 255]);
    // A 3 x 5 RGBA picture, one row per filter type (0 to 4), encoded here by hand.
    const width = 3;
    const pixel = (x: number, y: number) => [x * 40 + y, y * 30, (x + y) * 20, 200 + x];
    const rows: number[] = [];
    const raw = (x: number, y: number, c: number) => (x < 0 || y < 0 ? 0 : (pixel(x, y)[c] as number));
    for (let y = 0; y < 5; y += 1) {
      rows.push(y);
      for (let x = 0; x < width; x += 1) {
        for (let c = 0; c < 4; c += 1) {
          const [a, b, d] = [raw(x - 1, y, c), raw(x, y - 1, c), raw(x - 1, y - 1, c)];
          const p = a + b - d;
          const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - d) ? a : Math.abs(p - b) <= Math.abs(p - d) ? b : d;
          const predicted = [0, a, b, (a + b) >> 1, paeth][y] as number;
          rows.push((raw(x, y, c) - predicted) & 0xff);
        }
      }
    }
    const chunk = (type: string, data: Buffer) => {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(data.length);
      return Buffer.concat([length, Buffer.from(type, "latin1"), data, Buffer.alloc(4)]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(5, 4);
    header.set([8, 6, 0, 0, 0], 8);
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.from(rows))), chunk("IEND", Buffer.alloc(0))]);
    const decoded = decodePng(png);
    for (let y = 0; y < 5; y += 1) for (let x = 0; x < width; x += 1) expect(Array.from(decoded.rgba.slice((y * width + x) * 4, (y * width + x) * 4 + 4)), `${x},${y}`).toEqual(pixel(x, y));
    expect(() => decodePng(new Uint8Array([1, 2, 3]))).toThrow("not a PNG");
  });
});

describe("the build file's real-data cases (ticket 3.36)", () => {
  const examples = parseReadinessExamples(readFileSync(new URL("../../api/eval/build.json", import.meta.url), "utf8"));
  if ("error" in examples) throw new Error(examples.error);
  const byKind = (kind: string) => examples.find((example) => example.category === kind);

  it("holds a statistics app naming a public host, an approximate-figures app and francky's globe facing GLOBE_VIEW, each a case kind", () => {
    const source = byKind("data-source");
    expect(sourceHosts(source?.spec ?? "")).toEqual(["api.worldbank.org"]);
    expect(byKind("data-approximate")?.spec).toMatch(/approximate/);
    expect(byKind("data-approximate")?.spec).not.toMatch(/https:|\.org|\.com/);
    const globe = byKind("globe")?.spec ?? "";
    expect(globe).toContain(`centred on Chad (about ${GLOBE_VIEW.lat}° north, ${GLOBE_VIEW.lng}° east), on a plain dark background, and it turns only when the visitor drags it`);
    expect(globe).toMatch(/Natural Earth/);
    expect(globe).toMatch(/approximate/);
    // The spec names no globe library: rule 19 must lead the builder to one.
    expect(globe).not.toMatch(/globe\.gl|three|d3|leaflet|cesium/i);
    for (const kind of ["data-source", "data-approximate", "globe"]) expect(anyIdeaKindOf(kind)).toBe(kind);
  });

  it("scoreBuild reports the real-data checks' problems and names them when they pass", () => {
    const plain: BuildEvalOutcome = {
      outcome: "handed-over",
      failureReasons: [],
      steps: ["preparing", "writing", "checking", "committing", "deploying"],
      files: 4,
      commits: 1,
      checkPassed: true,
      consoleErrors: [],
      overflow: 0,
      missing: [],
      outsideHosts: ["api.worldbank.org"],
      editLink: { editorCanSave: true, editorControls: 1, savedOnOpen: 0, saved: true, editorOverflow: 0, editorErrors: [], visitorCanSave: false, visitorControls: [], visitorRefused: false, secretLeaks: [] },
      fetches: 1,
      fetchHosts: ["api.worldbank.org"],
      durationMs: 1,
      usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
    };
    const outcome: BuildEvalOutcome = { ...plain, dataSource: { hosts: ["api.worldbank.org"], inCode: true, requested: ["api.worldbank.org"], tables: [] } };
    expect(scoreBuild(outcome, true)).toMatchObject({ pass: true, detail: expect.stringContaining("loads api.worldbank.org while it runs, no table of more than 20 hand-typed figures") });
    expect(scoreBuild({ ...outcome, dataSource: { hosts: ["api.worldbank.org"], inCode: true, requested: ["api.worldbank.org"], tables: ["app.js line 3: 56 figures"] } })).toEqual({
      pass: false,
      detail: "hand-typed table(s) of more than 20 figures: app.js line 3: 56 figures",
    });
    expect(scoreBuild({ ...plain, approximate: { readme: false, blocks: 1, unlabelled: [], wordShown: true, figuresExpected: true } })).toEqual({
      pass: false,
      detail: "README.md does not say the figures are approximate",
    });
    const globe = { libraries: ["globe.gl@2.34.4"], loadedScripts: [], failedScripts: [], globe: true, hovers: GLOBE_TARGETS.map((t) => ({ country: t.country, shown: true, saw: t.country })), errors: [] };
    expect(scoreBuild({ ...plain, globe })).toMatchObject({ pass: true, detail: expect.stringContaining("globe.gl@2.34.4 from a CDN, hovering named Chad, Sudan, Niger, Libya") });
  });
});
