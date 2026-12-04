/**
 * The in-memory workshop an app is opened on (moved here from the build eval in ticket 3.37, so the builder's page check,
 * ./page-check.ts, and the eval share one copy): the app's files under the apps' CSP at `<origin>/apps/<nickname>/`,
 * the data API (ticket 2.4) and, since ticket 3.19, the media API (ticket 3.18) and `/app-media/...`, and since 3.22 the
 * AI route with fixed answers (no Bedrock). Without a token (a visitor) every write is refused with 401 as the real API
 * refuses it; with `token`, writes are stored, read back, and files are judged by the real format check and served back.
 * Everything is answered by Playwright's routing: no server listens, no port is opened.
 */
import type { Page, Route } from "playwright-core";
import { APP_MEDIA_CONTENT_SECURITY_POLICY, APPS_CONTENT_SECURITY_POLICY } from "../../infra/lib/config.js";
import { AI_PREFLIGHT_HEADERS } from "../api/app-ai/ai.js";
import { parseAppAiRequest, type AppAiRequest } from "../api/app-ai/tasks.js";
import { inspectMedia, MEDIA_CONTENT_TYPES } from "../api/app-media/formats.js";
import type { AppFile } from "../api/build/check.js";
import { contentTypeOf } from "../api/deploy/deploy.js";
import { APP_AI_TEXTS, APP_EDIT_LINK_TEXTS } from "../api/workshop/texts.js";

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, PUT, DELETE", "access-control-allow-headers": "content-type, accept, authorization" };
/** What the in-memory data API answers a write without the app's edit secret, as the real one does (3.26). */
const VIEW_ONLY = JSON.stringify({ message: APP_EDIT_LINK_TEXTS.viewOnly });
const MEDIA_ID = /^[A-Za-z0-9_-]{22}$/;
const MEDIA_MESSAGES = { unsupported: "Send a photo as a JPEG, or a voice recording as WebM, Ogg or MP4 audio." };

/** Where the stand-in workshop lives: its https origin (never resolved: routed), the app's nickname and the writer's. */
export interface StandInWorkshop {
  origin: string;
  nickname: string;
  /** The nickname the data API names as the writer with the edit link (`whoAmI`, `updatedBy`). */
  writer: string;
}

/** What the app did on the stand-in workshop (the eval reads it). */
export interface StandInApi {
  data: Map<string, string>;
  media: Map<string, { bytes: Buffer; type: string }>;
  /** Every data and media write the app sent: method, path, status, and for data the body. */
  writes: { method: string; path: string; status: number; body: string }[];
  /** Ticket 3.22: every AI request (POST) the app sent: its task, the stand-in's status and answer, and how many writes came before it. */
  ai: { task: string | undefined; status: number; answer: unknown; writesBefore: number }[];
}

/** Ticket 3.22: the stand-in AI route's fixed answers (no Bedrock): what the build check looks for afterwards. */
export const STAND_IN_TAGS = ["sunflower", "crayon"];
export const STAND_IN_RECEIPT = { text: "Bäckerei Sonnenschein", date: "2026-11-14", amount: 12.4, currency: "EUR" };
export const STAND_IN_TRANSCRIPT = { text: "An idea for the next team lunch.", language: "en-US" };
/** Ticket 3.30: the stand-in's answer to `ask`, with a word (Marguerite) no app would write by itself. */
export const STAND_IN_ASK = "Summary: Marguerite will book the room for Thursday; the team agreed to try the new lunch place.";

/** The stand-in's answer to a checked request: as the real route's shapes (ticket 3.21), with fixed values. */
export function standInAnswer(request: AppAiRequest): Record<string, unknown> {
  if (request.task === "tag-photo") return { tags: request.tags.length > 0 ? request.tags.slice(0, 2) : STAND_IN_TAGS };
  if (request.task === "sort-text") return { categories: request.categories.slice(0, 1) };
  if (request.task === "transcribe") return { ...STAND_IN_TRANSCRIPT };
  if (request.task === "ask") return { text: STAND_IN_ASK };
  const values: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const field of request.fields) {
    values[field.name] =
      field.type === "text" ? STAND_IN_RECEIPT.text : field.type === "date" ? STAND_IN_RECEIPT.date : field.type === "number" ? STAND_IN_RECEIPT.amount : { amount: STAND_IN_RECEIPT.amount, currency: STAND_IN_RECEIPT.currency };
  }
  return { values };
}

/** Routes `workshop.origin` on `page` to the stand-in workshop serving `files`; `token` is the edit secret writes need. */
export async function routeWorkshop(page: Page, files: readonly AppFile[], token: string | undefined, workshop: StandInWorkshop): Promise<StandInApi> {
  const { origin, nickname, writer } = workshop;
  const api: StandInApi = { data: new Map(), media: new Map(), writes: [], ai: [] };
  const byPath = new Map(files.filter((file) => file.kind === "file").map((file) => [file.path, file]));
  const json = (route: Route, status: number, body: string) => route.fulfill({ status, headers: { ...CORS, "content-type": "application/json" }, body });
  await page.route(`${origin}/**`, async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const dataPrefix = `/api/apps/${nickname}/data/`;
    const mediaPrefix = `/api/apps/${nickname}/media/`;
    const signedIn = token !== undefined && request.headers().authorization === `Bearer ${token}`;
    if (path === `/api/apps/${nickname}/ai`) {
      if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: { ...AI_PREFLIGHT_HEADERS } });
      const call: StandInApi["ai"][number] = { task: undefined, status: 0, answer: undefined, writesBefore: api.writes.length };
      api.ai.push(call);
      const answer = (status: number, body: unknown) => {
        call.status = status;
        call.answer = body;
        return json(route, status, JSON.stringify(body));
      };
      if (request.method() !== "POST") return answer(404, { message: "Not found." });
      if (!signedIn) return answer(401, { message: APP_EDIT_LINK_TEXTS.viewOnly });
      let body: unknown;
      try {
        body = JSON.parse(request.postData() ?? "");
      } catch {
        body = undefined;
      }
      // The real route's parser judges the request (ticket 3.21): never a free prompt, within the limits, this app's files.
      const parsed = parseAppAiRequest(body, nickname);
      if (!parsed.ok) return answer(400, { message: parsed.reason === "bad-request" ? APP_AI_TEXTS.badRequest : APP_AI_TEXTS.photoNotInApp });
      call.task = parsed.request.task;
      const mediaIds = parsed.request.task === "sort-text" ? [] : parsed.request.task === "ask" ? parsed.request.mediaIds : [parsed.request.mediaId];
      if (mediaIds.some((id) => !api.media.has(id))) return answer(400, { message: APP_AI_TEXTS.mediaNotFound });
      return answer(200, standInAnswer(parsed.request));
    }
    if (path.startsWith(dataPrefix) || path.startsWith(mediaPrefix)) {
      if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
      const write = request.method() === "PUT" || request.method() === "DELETE";
      // Without the edit secret every write is refused as the real API refuses it (workshop-data.js sends none then).
      if (write && !signedIn) {
        api.writes.push({ method: request.method(), path, status: 401, body: "" });
        return json(route, 401, VIEW_ONLY);
      }
      if (path.startsWith(mediaPrefix)) {
        const id = path.slice(mediaPrefix.length);
        if (!MEDIA_ID.test(id) || !write) return json(route, 400, JSON.stringify({ message: "Bad request." }));
        if (request.method() === "DELETE") {
          api.media.delete(id);
          api.writes.push({ method: "DELETE", path, status: 204, body: "" });
          return route.fulfill({ status: 204, headers: CORS });
        }
        const bytes = request.postDataBuffer() ?? Buffer.alloc(0);
        const found = inspectMedia(bytes);
        const status = found === undefined || api.media.has(id) ? 415 : 201;
        api.writes.push({ method: "PUT", path, status, body: "" });
        if (found === undefined || status !== 201) return json(route, 415, JSON.stringify({ message: MEDIA_MESSAGES.unsupported }));
        const stored = found.kind === "jpeg" ? found.photo : bytes;
        api.media.set(id, { bytes: stored, type: MEDIA_CONTENT_TYPES[found.kind] });
        return json(route, 201, JSON.stringify({ address: `${origin}/app-media/${nickname}/${id}`, contentType: MEDIA_CONTENT_TYPES[found.kind], bytes: stored.length }));
      }
      const key = path.slice(dataPrefix.length);
      if (url.searchParams.get("whoami") === "1") {
        return signedIn ? json(route, 200, JSON.stringify({ nickname: writer })) : json(route, 401, VIEW_ONLY);
      }
      if (request.method() === "PUT") {
        const body = request.postData() ?? "";
        api.data.set(key, body);
        api.writes.push({ method: "PUT", path, status: 204, body });
        return route.fulfill({ status: 204, headers: CORS });
      }
      if (request.method() === "DELETE") {
        api.data.delete(key);
        api.writes.push({ method: "DELETE", path, status: 204, body: "" });
        return route.fulfill({ status: 204, headers: CORS });
      }
      // A visitor sees nothing stored (nobody could save): every key reads null, with `?info=1` too.
      const value = api.data.get(key) ?? "null";
      const by = api.data.has(key) ? JSON.stringify(writer) : "null";
      const body = url.searchParams.get("info") === "1" ? `{"value":${value},"updatedBy":${by},"updatedAt":${by === "null" ? "null" : '"2026-11-27T10:00:00.000Z"'}}` : value;
      return json(route, 200, body);
    }
    const stored = path.startsWith(`/app-media/${nickname}/`) ? api.media.get(path.slice(`/app-media/${nickname}/`.length)) : undefined;
    if (stored !== undefined) {
      return route.fulfill({ status: 200, headers: { "content-type": stored.type, "content-security-policy": APP_MEDIA_CONTENT_SECURITY_POLICY, "x-content-type-options": "nosniff" }, body: stored.bytes });
    }
    const appPrefix = `/apps/${nickname}/`;
    const relative = path.startsWith(appPrefix) ? path.slice(appPrefix.length) || "index.html" : "";
    const file = byPath.get(relative);
    if (file === undefined) return route.fulfill({ status: 404, body: "" });
    return route.fulfill({
      status: 200,
      headers: { "content-type": contentTypeOf(relative), "content-security-policy": APPS_CONTENT_SECURITY_POLICY, "x-content-type-options": "nosniff" },
      body: Buffer.from(file.bytes),
    });
  });
  return api;
}
