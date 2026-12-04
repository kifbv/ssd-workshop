// Ticket 3.36: the build eval's checks for real data, approximate figures and proven libraries (pure functions and the
// in-page scripts they need; ./build.ts runs them on a built app).
// - `data-source`: a statistics app whose spec names a public source: the app's code names the source's host, the page
//   asks it while it runs, and no table of more than 20 hand-typed figures sits in the app's code or data files.
// - `data-approximate`: an app whose figures are written by hand: the word "approximate" (or the spec's language's) next
//   to every block of figures the page shows, and in README.md.
// - `globe`: francky's globe, replayed: a globe or map library loaded with a script tag from a CDN, and hovering four
//   known countries (where the globe shows them, worked out from the globe's disc on a screenshot and the view the spec
//   asks for) shows their names.
import { inflateSync } from "node:zlib";
import type { AppFile } from "../../api/build/check.js";
import { packageRequest } from "./cdn.js";

// ---- hand-typed figures ----

/** More hand-typed figures than this in one literal is a table of invented figures (3.35's "at most about 20 entries"). */
export const MAX_HAND_TYPED_FIGURES = 20;

/** An array or object literal holding numbers typed in the code: the line it starts on and how many numbers it holds (nested ones included). */
export interface FigureTable {
  line: number;
  figures: number;
}

/** Keywords after which an expression starts (so `[`, `{` and `/` open a literal, not an index, a block or a division). */
const EXPRESSION_KEYWORDS = new Set(["return", "typeof", "case", "in", "of", "new", "delete", "void", "throw", "yield", "await", "instanceof"]);
const NUMBER = /^(?:0[xXoObB][\da-fA-F_]+n?|\d[\d_]*(?:\.[\d_]*)?(?:[eE][+-]?\d+)?n?|\.\d[\d_]*(?:[eE][+-]?\d+)?)/;
const IDENTIFIER = /^[A-Za-z_$À-￿][\w$À-￿]*/;

/**
 * The array and object literals of a JavaScript (or, with `json`, JSON) text that hold more than `limit` numeric literals,
 * counted over the outermost literal (an array of objects of one figure each counts every figure). A rough scanner, not a
 * parser: it skips comments, strings, template literals and regular expressions, tells an array literal from an index by
 * what comes before `[`, and an object literal from a block by what comes before `{`. Numbers in calls and blocks outside
 * any literal are not counted.
 */
export function figureTables(source: string, limit = MAX_HAND_TYPED_FIGURES, json = false): FigureTable[] {
  type Previous = "start" | "value" | "operator" | "arrow" | "close-brace" | "statement";
  const frames: { literal: boolean; line: number; count: number; close: string }[] = [];
  const found: FigureTable[] = [];
  let previous: Previous = json ? "operator" : "start";
  let line = 1;
  let i = 0;
  const n = source.length;
  const valueBefore = (): boolean => previous === "value";
  const skipString = (quote: string): void => {
    i += 1;
    while (i < n && source[i] !== quote) {
      if (source[i] === "\\") i += 1;
      else if (source[i] === "\n") {
        if (quote !== "`") break;
        line += 1;
      }
      i += 1;
    }
    i += 1;
  };
  const skipTemplate = (): void => {
    i += 1;
    while (i < n && source[i] !== "`") {
      if (source[i] === "\\") i += 2;
      else if (source[i] === "$" && source[i + 1] === "{") {
        // The expression inside `${...}`: skip to its closing brace, minding nested braces and strings.
        i += 2;
        let depth = 1;
        while (i < n && depth > 0) {
          const c = source[i] as string;
          if (c === "{") depth += 1;
          else if (c === "}") depth -= 1;
          else if (c === "'" || c === '"') {
            skipString(c);
            continue;
          } else if (c === "`") {
            skipTemplate();
            continue;
          } else if (c === "\n") line += 1;
          i += 1;
        }
      } else {
        if (source[i] === "\n") line += 1;
        i += 1;
      }
    }
    i += 1;
  };
  const skipRegex = (): void => {
    i += 1;
    let inClass = false;
    while (i < n && source[i] !== "\n") {
      const c = source[i];
      if (c === "\\") i += 1;
      else if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) break;
      i += 1;
    }
    i += 1;
    while (i < n && /[a-z]/i.test(source[i] as string)) i += 1;
  };
  while (i < n) {
    const c = source[i] as string;
    if (c === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    if (c === "/" && source[i + 1] === "/") {
      while (i < n && source[i] !== "\n") i += 1;
      continue;
    }
    if (c === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? n : end + 2;
      for (let k = i; k < stop; k += 1) if (source[k] === "\n") line += 1;
      i = stop;
      continue;
    }
    if (c === "'" || c === '"') {
      skipString(c);
      previous = "value";
      continue;
    }
    if (c === "`") {
      skipTemplate();
      previous = "value";
      continue;
    }
    if (c === "/") {
      if (valueBefore()) {
        i += 1;
        previous = "operator";
      } else {
        skipRegex();
        previous = "value";
      }
      continue;
    }
    const rest = source.slice(i, i + 64);
    const number = /[\d.]/.test(c) ? NUMBER.exec(rest) : null;
    if (number !== null && (c !== "." || /\d/.test(source[i + 1] ?? ""))) {
      for (const frame of frames) if (frame.literal) frame.count += 1;
      i += number[0].length;
      previous = "value";
      continue;
    }
    const word = IDENTIFIER.exec(rest);
    if (word !== null) {
      // Read the whole identifier (it may be longer than the window).
      let end = i + word[0].length;
      while (end < n && /[\w$À-￿]/.test(source[end] as string)) end += 1;
      const name = source.slice(i, end);
      previous = EXPRESSION_KEYWORDS.has(name) ? "operator" : "value";
      i = end;
      continue;
    }
    if (c === "=" && source[i + 1] === ">") {
      i += 2;
      previous = "arrow";
      continue;
    }
    if (c === "[" || c === "{" || c === "(") {
      const literal = c === "[" ? !valueBefore() : c === "{" ? previous === "operator" : false;
      frames.push({ literal, line, count: 0, close: c === "[" ? "]" : c === "{" ? "}" : ")" });
      previous = "operator";
      i += 1;
      continue;
    }
    if (c === "]" || c === "}" || c === ")") {
      const frame = frames.pop();
      if (frame !== undefined && frame.literal && !frames.some((f) => f.literal) && frame.count > limit) found.push({ line: frame.line, figures: frame.count });
      // After `}` a block ended (a statement may follow) or an object literal ended (a value): `/` after it is rare either way.
      previous = c === "}" && frame?.literal !== true ? "close-brace" : "value";
      i += 1;
      continue;
    }
    previous = c === ";" ? "statement" : "operator";
    i += 1;
  }
  return found;
}

/** The app's own code and data files: scripts and JSON, not the workshop's data client and not the server code. */
const appCodeFiles = (files: readonly AppFile[]): AppFile[] =>
  files.filter((file) => file.kind === "file" && /\.(?:js|json)$/i.test(file.path) && file.path !== "workshop-data.js" && !file.path.startsWith("server/"));

/** Every table of more than 20 hand-typed figures in the app's code and data files, as "app.js line 12: 56 figures". */
export function handTypedTables(files: readonly AppFile[]): string[] {
  return appCodeFiles(files).flatMap((file) =>
    figureTables(new TextDecoder().decode(file.bytes), MAX_HAND_TYPED_FIGURES, file.path.toLowerCase().endsWith(".json")).map((table) => `${file.path} line ${table.line}: ${table.figures} figures`),
  );
}

// ---- a named public source, loaded while the app runs ----

/** The web hosts a spec names (`api.worldbank.org`), lower case, each once: the sources its data must come from. */
export function sourceHosts(spec: string): string[] {
  const hosts = Array.from(spec.matchAll(/(?<![\w.@-])((?:[a-z0-9-]+\.)+(?:org|com|net|io|int|gov|edu|info|app|dev))(?![\w-])/gi), (m) => (m[1] ?? "").toLowerCase());
  return [...new Set(hosts)].sort();
}

/**
 * Ticket 3.36 (criterion 1), `data-source`: the hosts the spec names, whether the app's code names one of them, the hosts
 * among them that the page asked while it ran (requests, whatever the answer: the session's network may refuse them), and
 * the tables of more than 20 hand-typed figures in the app's code and data files.
 */
export interface DataSourceCheck {
  hosts: string[];
  inCode: boolean;
  requested: string[];
  tables: string[];
}

export function dataSourceCheck(files: readonly AppFile[], spec: string, requestedHosts: readonly string[]): DataSourceCheck {
  const hosts = sourceHosts(spec);
  const code = appCodeFiles(files)
    .filter((file) => file.path.toLowerCase().endsWith(".js"))
    .map((file) => new TextDecoder().decode(file.bytes).toLowerCase())
    .join("\n");
  const matches = (host: string) => hosts.some((source) => host === source || host.endsWith(`.${source}`));
  return {
    hosts,
    inCode: hosts.some((host) => code.includes(host)),
    requested: [...new Set(requestedHosts.map((host) => host.toLowerCase().replace(/:\d+$/, "")).filter(matches))].sort(),
    tables: handTypedTables(files),
  };
}

export function loadedSourceProblem(check: DataSourceCheck): string | undefined {
  const problems: string[] = [];
  if (check.hosts.length === 0) problems.push("the spec names no source's web address (an eval example error)");
  else {
    if (!check.inCode) problems.push(`the app's code never names ${check.hosts.join(" or ")}`);
    if (check.requested.length === 0) problems.push(`the page never asked ${check.hosts.join(" or ")} while it ran`);
  }
  if (check.tables.length > 0) problems.push(`hand-typed table(s) of more than ${MAX_HAND_TYPED_FIGURES} figures: ${check.tables.join(", ").slice(0, 200)}`);
  return problems.length === 0 ? undefined : problems.join("; ");
}

// ---- figures labelled approximate ----

/** "approximate" in the workshop's languages (English and French "approximat...", Spanish, Portuguese, Italian, German). */
export const APPROXIMATE_WORDS = /approximat|aproximad|approssimativ|ungefähr|geschätzt|näherungsweise/i;

/** Whether README.md says some figures are approximate. */
export const readmeSaysApproximate = (files: readonly AppFile[]): boolean =>
  files.some((file) => file.kind === "file" && file.path.toLowerCase() === "readme.md" && APPROXIMATE_WORDS.test(new TextDecoder().decode(file.bytes)));

/**
 * Ticket 3.36: the blocks of figures on screen and whether each is labelled. A figure is a number of two digits or more
 * (separators allowed: 8,849 or 37.4); a block is the deepest visible element whose text holds 3 figures or more (a
 * table, a list). It is labelled when the word (`source`, a regular expression's source, case ignored) is in its text,
 * in its parent's (a heading or note beside it; never the body's), or in the elements just before and after it. Run in
 * the page; answers { blocks, unlabelled (each block's first words), wordShown (the word anywhere visible) }.
 */
export const APPROXIMATE_SCRIPT = `((source) => {
  const word = new RegExp(source, "i");
  const figures = (text) => (text.match(/\\d+(?:[.,\\u00a0\\u202f ]\\d+)*/g) || []).filter((f) => f.replace(/\\D/g, "").length >= 2).length;
  const visible = (el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && el.getBoundingClientRect().width > 0;
  const text = (el) => (el && el.innerText) || "";
  const all = Array.from(document.body.querySelectorAll("*")).filter((el) => !["SCRIPT", "STYLE", "TEMPLATE", "INPUT", "SELECT", "TEXTAREA", "OPTION"].includes(el.tagName) && visible(el));
  const many = all.filter((el) => figures(text(el)) >= 3);
  const blocks = many.filter((el) => !many.some((other) => other !== el && el.contains(other)));
  const unlabelled = [];
  for (const block of blocks) {
    const parent = block.parentElement;
    const near = [block, parent && parent !== document.body && parent !== document.documentElement ? parent : null, block.previousElementSibling, block.nextElementSibling];
    if (!near.some((el) => el && word.test(text(el)))) unlabelled.push(text(block).replace(/\\s+/g, " ").trim().slice(0, 60));
  }
  return { blocks: blocks.length, unlabelled, wordShown: word.test(document.body.innerText || "") };
})`;

/**
 * Ticket 3.36 (criterion 2), `data-approximate` (and the globe's figures): whether README.md says the figures are
 * approximate, the blocks of figures seen on all screens, those without the word next to them, and whether the word was
 * shown at all (on a screen, or in a tooltip the eval's hovers opened). `figuresExpected`: the page must show a block of
 * figures (an app listing its figures; the globe shows its figures one country at a time).
 */
export interface ApproximateCheck {
  readme: boolean;
  blocks: number;
  unlabelled: string[];
  wordShown: boolean;
  figuresExpected: boolean;
}

export function approximateProblem(check: ApproximateCheck): string | undefined {
  const problems: string[] = [];
  if (!check.readme) problems.push('README.md does not say the figures are approximate');
  if (check.figuresExpected && check.blocks === 0) problems.push("no block of figures shown on any screen");
  if (check.unlabelled.length > 0) problems.push(`figures without "approximate" next to them: ${check.unlabelled.map((u) => `"${u}"`).join(", ").slice(0, 200)}`);
  if (!check.wordShown) problems.push('the page never shows the word "approximate"');
  return problems.length === 0 ? undefined : problems.join("; ");
}

// ---- a globe or map library, and hovering known countries ----

/** npm packages that draw globes, maps or map projections (their CDN script tags count as "a known library"). */
export const GLOBE_LIBRARIES = [
  "globe.gl",
  "three-globe",
  "three",
  "d3",
  "d3-geo",
  "d3-geo-projection",
  "leaflet",
  "maplibre-gl",
  "mapbox-gl",
  "cesium",
  "ol",
  "openlayers",
  "@openglobus/og",
  "echarts",
  "echarts-gl",
  "plotly.js",
  "plotly.js-dist",
  "plotly.js-dist-min",
  "plotly.js-geo-dist",
  "deck.gl",
  "@deck.gl/core",
] as const;

/** The known globe and map libraries the app's pages load with a script tag from a CDN, as "name@version", each once. */
export function globeLibraryScripts(files: readonly AppFile[]): string[] {
  const found = new Set<string>();
  for (const file of files) {
    if (file.kind !== "file" || !file.path.toLowerCase().endsWith(".html")) continue;
    for (const tag of new TextDecoder().decode(file.bytes).matchAll(/<script\b[^>]{0,2000}?\bsrc\s*=\s*["']([^"']{1,2000})["']/gi)) {
      const request = packageRequest(tag[1] ?? "");
      if (request !== undefined && (GLOBE_LIBRARIES as readonly string[]).includes(request.name)) found.add(`${request.name}@${request.version}`);
    }
  }
  return [...found].sort();
}

/** Where the globe faces when the page opens: francky's spec fixture asks for this view (Chad, in the middle of Africa). */
export const GLOBE_VIEW = { lat: 15, lng: 20 } as const;

/**
 * The countries the eval hovers, each 10 to 11 degrees from the view's centre or at it, with 3 or more degrees to its borders
 * (Natural Earth's 110m outlines): a globe mirrored east-west names Niger for Sudan and Sudan for Niger, one mirrored
 * north-south names Chad or the Central African Republic for Libya. `pattern` finds the name in the page's text.
 */
export const GLOBE_TARGETS: readonly { country: string; lat: number; lng: number; pattern: RegExp }[] = [
  { country: "Chad", lat: 15, lng: 20, pattern: /\bChad\b/g },
  { country: "Sudan", lat: 15, lng: 30, pattern: /(?<!South |S\. ?)\bSudan\b/g },
  { country: "Niger", lat: 16, lng: 10.5, pattern: /\bNiger\b/g },
  { country: "Libya", lat: 25.5, lng: 19, pattern: /\bLibya\b/g },
];

/** At least this many of GLOBE_TARGETS must show their name when hovered (criterion 3: "three known countries"). */
export const GLOBE_TARGETS_NEEDED = 3;

/** A globe's disc on a screenshot: its centre and radius in pixels. */
export interface Disc {
  x: number;
  y: number;
  r: number;
}

/**
 * The globe's disc in a screenshot (RGBA pixels, row by row): the background is the corners' colour, and pixels that
 * differ from it are the globe, its glow or its land (a globe drawn without a picture may show only its land and its
 * glow). The disc is the box around the rows and columns holding at least 4 such pixels (a lone star or speck is left
 * out): its centre is the box's centre and its radius half the box's side; a side cut by the picture's edge is left out.
 * Undefined when too little differs or the disc is smaller than 30 px.
 */
export function discOf(rgba: Uint8Array, width: number, height: number): Disc | undefined {
  if (width < 8 || height < 8 || rgba.length < width * height * 4) return undefined;
  const at = (x: number, y: number, c: number) => rgba[(y * width + x) * 4 + c] as number;
  const corners: number[][] = [];
  for (const [cx, cy] of [
    [0, 0],
    [width - 4, 0],
    [0, height - 4],
    [width - 4, height - 4],
  ] as const) {
    for (let y = cy; y < cy + 4; y += 1) for (let x = cx; x < cx + 4; x += 1) corners.push([at(x, y, 0), at(x, y, 1), at(x, y, 2)]);
  }
  const median = (c: number) => {
    const values = corners.map((p) => p[c] as number).sort((a, b) => a - b);
    return values[Math.floor(values.length / 2)] as number;
  };
  const background = [median(0), median(1), median(2)] as const;
  const rows = new Array<number>(height).fill(0);
  const columns = new Array<number>(width).fill(0);
  let count = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (Math.abs(at(x, y, 0) - background[0]) + Math.abs(at(x, y, 1) - background[1]) + Math.abs(at(x, y, 2) - background[2]) <= 24) continue;
      rows[y] = (rows[y] as number) + 1;
      columns[x] = (columns[x] as number) + 1;
      count += 1;
    }
  }
  if (count < width * height * 0.01) return undefined;
  const first = (counts: number[]) => counts.findIndex((n) => n >= 4);
  const last = (counts: number[]) => counts.length - 1 - [...counts].reverse().findIndex((n) => n >= 4);
  const [left, right, top, bottom] = [first(columns), last(columns), first(rows), last(rows)];
  if (left < 0 || top < 0) return undefined;
  const cutAcross = left === 0 || right === width - 1;
  const cutDown = top === 0 || bottom === height - 1;
  const across = (right - left + 1) / 2;
  const down = (bottom - top + 1) / 2;
  if (cutAcross && cutDown) return undefined;
  // A cut side: the centre is the radius away from the side that is not cut.
  const r = cutAcross ? down : cutDown ? across : (across + down) / 2;
  const x = !cutAcross || (left === 0 && right === width - 1) ? (left + right) / 2 : left === 0 ? right - r : left + r;
  const y = !cutDown || (top === 0 && bottom === height - 1) ? (top + bottom) / 2 : top === 0 ? bottom - r : top + r;
  return r < 30 ? undefined : { x: Math.round(x), y: Math.round(y), r };
}

/**
 * The camera's distance from the globe's centre, in globe radii, for `globePoint` when nothing better is known: globe.gl's
 * default view (altitude 2.5). An orthographic globe (d3's) puts a point 10 degrees from the centre about 3 degrees
 * further out than this, which the targets' margins allow.
 */
export const CAMERA_DISTANCE = 3.5;

/** The vertical field of view of globe.gl's (three.js's) camera, in degrees. */
export const CAMERA_FIELD_OF_VIEW = 50;

/**
 * The camera's distance (in globe radii) that makes a globe look `disc.r` pixels wide in an element `height` pixels high,
 * for a perspective camera with a vertical field of view of `fieldOfView` degrees (globe.gl, three.js): the disc's edge is
 * where the camera's lines touch the sphere. Kept between 1.2 and 12 (a disc filling the element, or a dot).
 */
export function cameraDistanceOf(disc: Disc, height: number, fieldOfView = CAMERA_FIELD_OF_VIEW): number {
  const tangent = (disc.r * Math.tan((fieldOfView / 2) * (Math.PI / 180))) / (height / 2);
  const distance = 1 / Math.sin(Math.atan(tangent));
  return Number.isFinite(distance) ? Math.min(12, Math.max(1.2, distance)) : CAMERA_DISTANCE;
}

/**
 * Where (`lat`, `lng`) shows on a globe drawn in `disc` facing `view`, seen by a perspective camera `distance` radii from
 * its centre (the disc's edge is where the camera's lines touch the sphere). Undefined on the far side.
 */
export function globePoint(disc: Disc, view: { lat: number; lng: number }, lat: number, lng: number, distance = CAMERA_DISTANCE): { x: number; y: number } | undefined {
  const rad = Math.PI / 180;
  const [p, p0, dl] = [lat * rad, view.lat * rad, (lng - view.lng) * rad];
  const x = Math.cos(p) * Math.sin(dl);
  const y = Math.cos(p0) * Math.sin(p) - Math.sin(p0) * Math.cos(p) * Math.cos(dl);
  const z = Math.sin(p0) * Math.sin(p) + Math.cos(p0) * Math.cos(p) * Math.cos(dl);
  if (z <= 0) return undefined;
  const scale = Math.sqrt(distance * distance - 1) / (distance - z);
  return { x: disc.x + disc.r * x * scale, y: disc.y - disc.r * y * scale };
}

/**
 * Marks (`data-eval-globe`) the largest visible canvas or svg of at least 150 x 150 px and answers its box in the page, or
 * null. Run in the page.
 */
export const GLOBE_ELEMENT_SCRIPT = `(() => {
  document.querySelectorAll("[data-eval-globe]").forEach((el) => el.removeAttribute("data-eval-globe"));
  let best = null;
  let area = 0;
  for (const el of document.querySelectorAll("canvas, svg")) {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const box = el.getBoundingClientRect();
    if (box.width < 150 || box.height < 150 || box.width * box.height <= area) continue;
    best = el;
    area = box.width * box.height;
  }
  if (best === null) return null;
  best.setAttribute("data-eval-globe", "");
  const box = best.getBoundingClientRect();
  return { x: box.left, y: box.top, width: box.width, height: box.height };
})()`;

/** Whether hovering showed the name: it appears more often in the page's text after the hover than before. */
export function nameShown(before: string, after: string, pattern: RegExp): boolean {
  const count = (text: string) => Array.from(text.matchAll(new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`))).length;
  return count(after) > count(before);
}

/** What a hover added to the page's text: the lines after it that were not there before, joined (at most 80 characters). */
export function newText(before: string, after: string): string {
  const old = new Set(before.split("\n").map((l) => l.trim()));
  return after
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !old.has(l))
    .join(" / ")
    .slice(0, 80);
}

/**
 * Ticket 3.36 (criterion 3), `globe`: the known globe or map libraries the pages load with a script tag from a CDN
 * (`globeLibraryScripts`), the CDN scripts that loaded (2xx) and failed, whether a globe was found (a canvas or svg
 * showing a disc), each target's hover (the name shown, and what the hover added to the page), and console errors.
 */
export interface GlobeCheck {
  libraries: string[];
  loadedScripts: string[];
  failedScripts: string[];
  globe: boolean;
  hovers: { country: string; shown: boolean; saw: string }[];
  errors: string[];
}

export function globeProblem(check: GlobeCheck): string | undefined {
  const problems: string[] = [];
  if (check.libraries.length === 0) problems.push("no globe or map library loaded with a script tag from a CDN");
  if (check.failedScripts.length > 0) problems.push(`CDN script(s) that did not load: ${check.failedScripts.join(", ").slice(0, 200)}`);
  if (!check.globe) problems.push("no globe found (a canvas or svg showing a round globe on a plain background)");
  else {
    const shown = check.hovers.filter((h) => h.shown).length;
    if (shown < GLOBE_TARGETS_NEEDED) {
      problems.push(
        `hovering named ${shown} of ${check.hovers.length} countries: ${check.hovers
          .filter((h) => !h.shown)
          .map((h) => `${h.country} (saw "${h.saw}")`)
          .join(", ")
          .slice(0, 240)}`,
      );
    }
  }
  if (check.errors.length > 0) problems.push(`${check.errors.length} console error(s) on the globe: ${check.errors.join(" | ").slice(0, 300)}`);
  return problems.length === 0 ? undefined : problems.join("; ");
}

// ---- screenshots ----

/**
 * The pixels of a PNG (8 bits per channel, RGB or RGBA, not interlaced: what Chromium's screenshots are), as RGBA.
 * Throws on any other kind.
 */
export function decodePng(png: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const bytes = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  if (bytes.length < 8 || bytes.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let offset = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const data: Buffer[] = [];
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    const body = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      const [depth, colour, , , interlace] = [body[8], body[9], body[10], body[11], body[12]];
      if (depth !== 8 || (colour !== 2 && colour !== 6) || interlace !== 0) throw new Error("unsupported PNG");
      channels = colour === 6 ? 4 : 3;
    } else if (type === "IDAT") data.push(body);
    else if (type === "IEND") break;
    offset += 12 + length;
  }
  if (channels === 0 || width === 0 || height === 0) throw new Error("PNG without a header");
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * channels;
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const row = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[y * (stride + 1) + 1 + x] as number;
      const left = x >= channels ? (pixels[row + x - channels] as number) : 0;
      const up = y > 0 ? (pixels[row - stride + x] as number) : 0;
      const upLeft = y > 0 && x >= channels ? (pixels[row - stride + x - channels] as number) : 0;
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const estimate = left + up - upLeft;
        const [a, b, c] = [Math.abs(estimate - left), Math.abs(estimate - up), Math.abs(estimate - upLeft)];
        predicted = a <= b && a <= c ? left : b <= c ? up : upLeft;
      } else if (filter !== 0) throw new Error("bad PNG filter");
      pixels[row + x] = (value + predicted) & 0xff;
    }
  }
  if (channels === 4) return { width, height, rgba: pixels };
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < pixels.length; i += 3, j += 4) {
    rgba[j] = pixels[i] as number;
    rgba[j + 1] = pixels[i + 1] as number;
    rgba[j + 2] = pixels[i + 2] as number;
    rgba[j + 3] = 255;
  }
  return { width, height, rgba };
}
