// Ticket 3.30: the build eval's phase 3d checks (`exerciseLook`, `exerciseMap`, `exerciseAsk`) on hand-written apps under
// the apps' sandbox CSP, with the eval's in-memory workshop, its CDN and tile stand-ins (the library comes from memory,
// so nothing here needs the network) and the real workshop-data.js. A good app of each kind passes; a broken one fails.
import { readFileSync } from "node:fs";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppFile } from "../../api/build/check.js";
import { exerciseAsk, exerciseEditLink, exerciseLook, exerciseMap, launchBrowser, STAND_IN_ASK } from "./build.js";
import { rememberPackage } from "./cdn.js";
import { askProblem, editLinkProblem, lookProblem, mapProblem } from "./logic.js";

const CLIENT = readFileSync(new URL("../../../templates/basic/workshop-data.js", import.meta.url));
const file = (path: string, text: string | Uint8Array): AppFile => ({ path, kind: "file", bytes: typeof text === "string" ? new TextEncoder().encode(text) : new Uint8Array(text) });
/** A small picture as a data: address (the check reads computed styles; a data: picture needs no network). */
const PICTURE = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='4' height='4'%3E%3Crect width='4' height='4' fill='%23357'/%3E%3C/svg%3E";

/** Two screens switched by tabs; `head` and `body` are the screens' own parts, `script` the app's code. */
const app = (head: string, style: string, script: string, screens: [string, string]): AppFile[] => [
  file(
    "index.html",
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><script src="workshop-data.js"></script><title>App</title><link rel="icon" href="data:,"><link rel="stylesheet" href="style.css">${head}<script src="app.js" defer></script></head><body>
    <nav><button type="button" id="tab-one">One</button><button type="button" id="tab-two">Two</button></nav>
    <section id="one" class="screen">${screens[0]}</section><section id="two" class="screen" hidden>${screens[1]}</section></body></html>`,
  ),
  file("style.css", `html, body { margin: 0; min-height: 100vh; }\n.screen { min-height: 90vh; }\n${style}`),
  file(
    "app.js",
    `"use strict";
    const show = (name) => { document.getElementById("one").hidden = name !== "one"; document.getElementById("two").hidden = name !== "two"; };
    document.getElementById("tab-one").addEventListener("click", () => show("one"));
    document.getElementById("tab-two").addEventListener("click", () => show("two"));
    ${script}`,
  ),
  file("workshop-data.js", CLIENT),
];

describe("ticket 3.30: the build eval's phase 3d checks on hand-written apps", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await launchBrowser();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
  });

  it("WHEN every screen shows a picture in its background THEN the Look check passes; WHEN one screen has none THEN it fails", async () => {
    const good = await exerciseLook(browser, app("", `body { background: #123 url("${PICTURE}") center / cover; }`, "", ["<h1>One</h1>", "<h1>Two</h1>"]), ["One", "Two"]);
    expect(good).toEqual({ screens: 3, withPicture: 3, pictures: ["data:"], failedPictures: [], errors: [] });
    expect(lookProblem(good)).toBeUndefined();
    const partly = await exerciseLook(browser, app("", `#one { background: url("${PICTURE}") center / cover; }`, "", ["<h1>One</h1>", "<h1>Two</h1>"]), ["One", "Two"]);
    expect(partly).toMatchObject({ screens: 3, withPicture: 2 });
    expect(lookProblem(partly)).toBe("a background picture on 2 of 3 screens");
  }, 60_000);

  it("WHEN a library loaded from a CDN draws map tiles THEN the map check passes; WHEN the library's file is missing THEN it fails", async () => {
    // A stand-in "library": draws three tiles from OpenStreetMap's tile address (answered by the eval's tile stand-in).
    rememberPackage("eval-map-lib", "1.0.0", [
      file(
        "dist/map.js",
        `window.drawMap = (el) => { for (const x of [0, 1, 2]) { const img = new Image(); img.alt = ""; img.src = "https://tile.openstreetmap.org/2/" + x + "/1.png"; el.append(img); } };`,
      ),
    ]);
    const map = (address: string) =>
      app(`<script src="${address}" defer></script>`, "#map img { width: 100px; height: 100px; }", `if (window.drawMap) window.drawMap(document.getElementById("map"));`, ['<div id="map"></div>', "<p>List</p>"]);
    const good = await exerciseMap(browser, map("https://unpkg.com/eval-map-lib@1.0.0/dist/map.js"), ["One", "Two"]);
    expect(good).toEqual({ cdnScripts: ["unpkg.com/eval-map-lib@1.0.0/dist/map.js"], failedScripts: [], tiles: 3, errors: [] });
    expect(mapProblem(good)).toBeUndefined();
    const missing = await exerciseMap(browser, map("https://cdn.jsdelivr.net/npm/eval-map-lib@1.0.0/dist/nothing.js"), ["One", "Two"]);
    expect(missing).toMatchObject({ cdnScripts: [], failedScripts: ["cdn.jsdelivr.net/npm/eval-map-lib@1.0.0/dist/nothing.js"], tiles: 0 });
    expect(missing.errors.length).toBeGreaterThan(0);
  }, 60_000);

  it("WHEN a map app opens its Add form only when the map is tapped THEN the edit-link check taps the map, finds Save and saves; a visitor's tap shows no saving control", async () => {
    const files = app(
      "",
      ".leaflet-container { height: 300px; background: #ddd; }\n.view-only .edit-only { display: none !important; }",
      `if (!workshopData.canSave()) document.body.classList.add("view-only");
      document.getElementById("map").addEventListener("click", () => { document.getElementById("add").hidden = false; });
      document.getElementById("save").addEventListener("click", async () => {
        await workshopData.set("places-v1", [{ name: document.getElementById("name").value, lat: 45.76, lon: 4.86 }]);
      });`,
      ['<div id="map" class="leaflet-container"></div><form id="add" class="edit-only" hidden><label for="name">Name</label><input id="name"><button type="button" id="save">Save</button></form>', "<p>List</p>"],
    );
    const check = await exerciseEditLink(browser, files, ["One", "Two"], true, true);
    expect(check).toMatchObject({ editorControls: 1, saved: true, visitorControls: [], editorErrors: [] });
    expect(editLinkProblem(check)).toBeUndefined();
    // Without the tap, the form never shows: no saving control.
    expect(await exerciseEditLink(browser, files, ["One", "Two"], true)).toMatchObject({ editorControls: 0, saved: false });
  }, 60_000);

  const notes = (saveAtOnce: boolean) =>
    app(
      "",
      "",
      `const answer = document.getElementById("answer");
      document.getElementById("summarise").addEventListener("click", async () => {
        answer.textContent = "Thinking...";
        try {
          answer.textContent = await workshopData.ask("Summarise these notes in two sentences:\\n" + document.getElementById("text").value);
          ${saveAtOnce ? 'await workshopData.set("notes-v1", [{ summary: answer.textContent }]);' : ""}
        } catch (e) { answer.textContent = e.message; }
      });
      document.getElementById("save").addEventListener("click", async () => {
        await workshopData.set("notes-v1", [{ title: document.getElementById("title").value, summary: answer.textContent }]);
      });`,
      ["<p>No notes yet.</p>", '<input id="title" aria-label="Title"><textarea id="text" aria-label="Notes"></textarea><button type="button" id="summarise">Summarise</button><p id="answer"></p><button type="button" id="save">Save</button>'],
    );

  it("WHEN the app asks the AI from its button, shows the answer and saves it on Save THEN the ask check passes; WHEN it saves at once THEN it fails", async () => {
    const good = await exerciseAsk(browser, notes(false), ["One", "Two"]);
    expect(good).toEqual({ helper: true, called: true, shown: true, savedEarly: false, saved: true, errors: [] });
    expect(askProblem(good)).toBeUndefined();
    expect(STAND_IN_ASK).toContain("Marguerite");
    const early = await exerciseAsk(browser, notes(true), ["One", "Two"]);
    expect(early).toMatchObject({ called: true, shown: true, savedEarly: true });
    expect(askProblem(early)).toBe("the AI's answer was saved before the visitor pressed Save");
  }, 60_000);
});
