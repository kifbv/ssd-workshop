// Ticket 3.37: the builder image's smoke run (deploy workflow, after `docker build`, before the push): Chromium starts in
// the image as the non-root user, the way the page check (./page-check.ts) starts it, and draws a page. Plain JavaScript,
// as the image runs it: `node /app/chromium-smoke.mjs`. Exit code 0 and one JSON line when it works, 1 otherwise.
import console from "node:console";
import process from "node:process";
import { chromium } from "playwright-core";

const uid = typeof process.getuid === "function" ? process.getuid() : -1;
if (uid === 0) {
  console.error(JSON.stringify({ event: "chromium-smoke", outcome: "error", error: "running as root" }));
  process.exit(1);
}
const browser = await chromium.launch({ headless: true, chromiumSandbox: false, timeout: 30_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/tmp" } });
try {
  const page = await browser.newPage({ viewport: { width: 375, height: 740 } });
  await page.setContent("<!doctype html><p id=ok>ok</p>");
  const text = await page.textContent("#ok");
  const shot = await page.screenshot({ type: "jpeg", quality: 70 });
  if (text !== "ok" || shot.length === 0) throw new Error("the page did not draw");
  console.log(JSON.stringify({ event: "chromium-smoke", outcome: "ok", uid, chromium: browser.version() }));
} catch (error) {
  console.error(JSON.stringify({ event: "chromium-smoke", outcome: "error", error: error instanceof Error ? error.name : "error" }));
  process.exitCode = 1;
} finally {
  await browser.close();
}
