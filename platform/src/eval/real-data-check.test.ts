// Ticket 3.36: the build eval's real-data checks in Playwright's Chromium, on hand-written apps under the apps' sandbox
// CSP with the eval's in-memory workshop, its CDN stand-in (the "globe library" comes from memory, so nothing here needs
// the network) and the real workshop-data.js.
// - `exerciseApproximate`: figures labelled "approximate" next to them pass; a list without the word fails.
// - `exerciseGlobe`: a globe drawn and hovered through its library names the countries under the cursor; the same globe
//   with hand-written hover maths mirrored east-west (francky's bug) fails.
import { readFileSync } from "node:fs";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppFile } from "../../api/build/check.js";
import { exerciseApproximate, exerciseGlobe, launchBrowser } from "./build.js";
import { rememberPackage } from "./cdn.js";
import { approximateProblem, GLOBE_VIEW, globeProblem } from "./real-data.js";

const CLIENT = readFileSync(new URL("../../../templates/basic/workshop-data.js", import.meta.url));
const file = (path: string, text: string | Uint8Array): AppFile => ({ path, kind: "file", bytes: typeof text === "string" ? new TextEncoder().encode(text) : new Uint8Array(text) });

/** Two screens switched by tabs; `head` and `screens` are the app's own parts, `script` its code. */
const app = (head: string, style: string, script: string, screens: [string, string], readme = "# App\n"): AppFile[] => [
  file(
    "index.html",
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><script src="workshop-data.js"></script><title>App</title><link rel="icon" href="data:,"><link rel="stylesheet" href="style.css">${head}<script src="app.js" defer></script></head><body>
    <nav><button type="button" id="tab-one">One</button><button type="button" id="tab-two">Two</button></nav>
    <section id="one" class="screen">${screens[0]}</section><section id="two" class="screen" hidden>${screens[1]}</section></body></html>`,
  ),
  file("style.css", `html, body { margin: 0; }\n${style}`),
  file(
    "app.js",
    `"use strict";
    const show = (name) => { document.getElementById("one").hidden = name !== "one"; document.getElementById("two").hidden = name !== "two"; };
    document.getElementById("tab-one").addEventListener("click", () => show("one"));
    document.getElementById("tab-two").addEventListener("click", () => show("two"));
    ${script}`,
  ),
  file("README.md", readme),
  file("workshop-data.js", CLIENT),
];

describe("ticket 3.36: the build eval's real-data checks on hand-written apps", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await launchBrowser();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
  });

  const drinks = (label: string) =>
    `<h2>Drinks</h2>${label}<ul><li>Espresso, 30 ml: 63 mg</li><li>Filter coffee, 250 ml: 95 mg</li><li>Black tea, 250 ml: 47 mg</li><li>Cola, 330 ml: 34 mg</li></ul>`;

  it("WHEN the page shows its figures with \"approximate\" next to them and README.md says so THEN the approximate check passes", async () => {
    const good = await exerciseApproximate(browser, app("", "", "", [drinks("<p>Approximate figures: cups and brands vary.</p>"), "<h2>Today</h2><p>No cups yet.</p>"], "# Caffeine Guide\n\nThe caffeine figures are approximate, written by hand.\n"), ["One", "Two"]);
    expect(good).toEqual({ readme: true, blocks: 1, unlabelled: [], wordShown: true, figuresExpected: true });
    expect(approximateProblem(good)).toBeUndefined();
  }, 60_000);

  it("WHEN the figures show without the word, or README.md does not say so THEN it fails, naming the block", async () => {
    // The word only on another screen is not next to the figures.
    const bare = await exerciseApproximate(browser, app("", "", "", [drinks(""), "<p>All figures are approximate.</p>"]), ["One", "Two"]);
    expect(bare).toMatchObject({ readme: false, blocks: 1, unlabelled: ["Espresso, 30 ml: 63 mg Filter coffee, 250 ml: 95 mg Black te"], wordShown: true });
    expect(approximateProblem(bare)).toBe('README.md does not say the figures are approximate; figures without "approximate" next to them: "Espresso, 30 ml: 63 mg Filter coffee, 250 ml: 95 mg Black te"');
  }, 60_000);

  /**
   * A stand-in globe library: draws an orthographic globe facing `view` on a 2D canvas (dark background, blue sea, four
   * countries as latitude and longitude boxes) and gives `at(x, y)`, the place under a canvas pixel.
   */
  const GLOBE_LIBRARY = `window.EvalGlobe = function (canvas, view, countries) {
    const ctx = canvas.getContext("2d");
    const w = canvas.width, h = canvas.height, r = Math.min(w, h) * 0.4, cx = w / 2, cy = h / 2;
    const rad = Math.PI / 180, p0 = view.lat * rad, l0 = view.lng * rad;
    const at = (px, py) => {
      const x = (px - cx) / r, y = (cy - py) / r, rho = Math.hypot(x, y);
      if (rho > 1) return null;
      if (rho === 0) return { lat: view.lat, lng: view.lng };
      const c = Math.asin(rho);
      const lat = Math.asin(Math.cos(c) * Math.sin(p0) + (y * Math.sin(c) * Math.cos(p0)) / rho);
      const lng = l0 + Math.atan2(x * Math.sin(c), rho * Math.cos(c) * Math.cos(p0) - y * Math.sin(c) * Math.sin(p0));
      return { lat: lat / rad, lng: lng / rad };
    };
    const countryAt = (place) => (place && countries.find((k) => place.lat >= k.s && place.lat <= k.n && place.lng >= k.w && place.lng <= k.e)) || null;
    const image = ctx.createImageData(w, h);
    for (let py = 0; py < h; py += 1) for (let px = 0; px < w; px += 1) {
      const place = at(px, py), i = (py * w + px) * 4;
      image.data.set(place === null ? [10, 10, 20, 255] : countryAt(place) ? [200, 180, 120, 255] : [30, 80, 160, 255], i);
    }
    ctx.putImageData(image, 0, 0);
    return { at, countryAt };
  };`;

  /** francky's globe, drawn by the library; `mirrored`: the app works out the place under the cursor itself, east and west swapped. */
  const globeApp = (mirrored: boolean) =>
    app(
      '<script src="https://cdn.jsdelivr.net/npm/globe.gl@9.9.9/dist/globe.gl.min.js" defer></script>',
      "body { background: #0a0a14; color: #eee; }\n#tip { position: fixed; background: #fff; color: #000; }",
      `const countries = [
        { name: "Libya", s: 22, n: 33, w: 9, e: 25 },
        { name: "Niger", s: 11.7, n: 23.5, w: 0, e: 13.5 },
        { name: "Chad", s: 7.5, n: 22, w: 13.5, e: 24 },
        { name: "Sudan", s: 9, n: 22, w: 24, e: 38 },
      ];
      const canvas = document.getElementById("globe");
      const globe = window.EvalGlobe(canvas, ${JSON.stringify(GLOBE_VIEW)}, countries);
      const tip = document.getElementById("tip");
      canvas.addEventListener("mousemove", (event) => {
        const x = ${mirrored ? "canvas.width - event.offsetX" : "event.offsetX"};
        const country = globe.countryAt(globe.at(x, event.offsetY));
        tip.hidden = country === null;
        if (country !== null) {
          tip.textContent = country.name + ": share of land at risk 2 % (approximate)";
          tip.style.left = event.clientX + 12 + "px";
          tip.style.top = event.clientY + 12 + "px";
        }
      });
      canvas.addEventListener("mouseleave", () => { tip.hidden = true; });`,
      ['<p>Flooded areas and figures are approximate.</p><canvas id="globe" width="500" height="500"></canvas><div id="tip" hidden></div>', "<p>Notes</p>"],
      "# Flooded Earth\n\nThe flooded areas and the figures are approximate, written by hand.\n",
    );

  it("WHEN the globe library draws the globe and finds the country under the cursor THEN hovering names the four countries", async () => {
    rememberPackage("globe.gl", "9.9.9", [file("dist/globe.gl.min.js", GLOBE_LIBRARY)]);
    const { check, hoverTexts } = await exerciseGlobe(browser, globeApp(false));
    expect(check).toEqual({
      libraries: ["globe.gl@9.9.9"],
      loadedScripts: ["cdn.jsdelivr.net/npm/globe.gl@9.9.9/dist/globe.gl.min.js"],
      failedScripts: [],
      globe: true,
      hovers: ["Chad", "Sudan", "Niger", "Libya"].map((country) => ({ country, shown: true, saw: `${country}: share of land at risk 2 % (approximate)` })),
      errors: [],
    });
    expect(globeProblem(check)).toBeUndefined();
    expect(hoverTexts).toHaveLength(4);
  }, 60_000);

  it("WHEN the app's own hover maths are mirrored east-west (francky's bug) THEN the globe check fails, naming what showed instead", async () => {
    rememberPackage("globe.gl", "9.9.9", [file("dist/globe.gl.min.js", GLOBE_LIBRARY)]);
    const { check } = await exerciseGlobe(browser, globeApp(true));
    expect(check.hovers.map((h) => [h.country, h.shown])).toEqual([
      ["Chad", true],
      ["Sudan", false],
      ["Niger", false],
      ["Libya", true],
    ]);
    expect(globeProblem(check)).toMatch(/^hovering named 2 of 4 countries: Sudan \(saw "Niger: .*"\), Niger \(saw "Sudan: /);
  }, 60_000);

  it("WHEN the page has no globe library or no globe THEN the globe check fails", async () => {
    const { check } = await exerciseGlobe(browser, app("", "", "", ["<p>Nothing here</p>", "<p>Notes</p>"]));
    expect(check).toMatchObject({ libraries: [], globe: false, hovers: [] });
    expect(globeProblem(check)).toBe("no globe or map library loaded with a script tag from a CDN; no globe found (a canvas or svg showing a round globe on a plain background)");
  }, 60_000);
});
