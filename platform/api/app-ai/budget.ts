// The AI tasks' budgets (ticket 3.21, question 7): each UTC day, at most $1 of AI per signed-in writer across all apps
// (try 2, decided by Franck 2026-11-27: WRITER_AI_DAILY_BUDGET_USD), kept apart from every participant's own budget
// (ticket 3.3). Ticket 3.33: the app's and all apps' AI budgets ($1 and $10) became the running-cost caps ($1 per app
// and $15 for all apps a day, admin settings): an AI call counts on the app's running-cost figure and all apps' figure
// (../app-cost/), beside the writer's own AI counter. Pure: what a call may cost at most (reserved
// before it runs, so parallel calls cannot pass a budget by more than one call), what it did cost (tokens x Haiku 4.5's
// EU price, or Amazon Transcribe's $0.024 a minute), and whether a budget is spent. The table side is ./store.ts.
import { utcDay, type AppCostCaps } from "../app-cost/meter.js";
import { MAX_RECORDING_SECONDS, RECORDING_MARGIN_SECONDS } from "../app-media/media.js";
import { MODELS, TRANSCRIBE_MINIMUM_SECONDS, TRANSCRIBE_PRICE_PER_MINUTE } from "../settings.js";
import { requestTextBytes, type ModelRequest } from "./tasks.js";

/**
 * What one signed-in writer (the nickname stored with the app write token) may spend on AI tasks per UTC day, across
 * every app (ticket 3.21 try 2; decided by Franck 2026-11-27 04:15 UTC, ADDED to question 7's answer in docs/decisions.md). Without it,
 * one participant holding tokens for ten apps could use the whole $10 alone.
 */
export const WRITER_AI_DAILY_BUDGET_USD = 1;
/** The model's answer is at most this many tokens (a tool call with up to 12 values of 200 characters fits; an `ask` answer of about 700 words, ticket 3.30). */
export const MAX_OUTPUT_TOKENS = 1024;
/**
 * At most this many input tokens for a call's fixed parts (system prompt, tool definition and its schema, framing), on
 * top of the app's own texts: the longest prompt is ~500 tokens and Bedrock adds ~350 for tool use, so 2,000 is ample.
 */
export const PROMPT_TOKENS_BOUND = 2000;
/**
 * At most this many tokens for one photo: Claude scales an image down to at most ~1.15 megapixels (about 1,600 tokens,
 * width x height / 750) before reading it.
 */
export const IMAGE_TOKENS_BOUND = 1800;
/** Bedrock's Converse API takes images of at most 3.75 MB; a larger stored photo (up to 4 MB) is refused before the call. */
export const BEDROCK_MAX_IMAGE_BYTES = 3.75 * 1024 * 1024;
/** Amazon Transcribe reads at most the media API's longest recording: 5 minutes plus its 5 s margin. */
export const MAX_TRANSCRIBE_SECONDS = MAX_RECORDING_SECONDS + RECORDING_MARGIN_SECONDS;

const round = (usd: number): number => Math.round(usd * 1e8) / 1e8;

/** US dollars for one Haiku 4.5 call's tokens at the EU profile's prices. */
export function modelCost(inputTokens: number, outputTokens: number): number {
  const price = MODELS.appAi.price;
  return round((Math.max(0, inputTokens) * price.input + Math.max(0, outputTokens) * price.output) / 1_000_000);
}

/**
 * The most a model call for this request can cost, reserved against both budgets before it runs: the fixed parts, a
 * photo, the app's texts counted twice (in the user block and, as enums or descriptions, in the tool schema; a token is
 * at least one UTF-8 byte) and the longest answer.
 */
export function modelReservation(request: ModelRequest): number {
  // Ticket 3.30: an `ask` looks at 0 to 3 photos and has no tool schema, so its prompt is sent once.
  const photos = request.task === "sort-text" ? 0 : request.task === "ask" ? request.mediaIds.length : 1;
  const texts = (request.task === "ask" ? 1 : 2) * requestTextBytes(request);
  return modelCost(PROMPT_TOKENS_BOUND + photos * IMAGE_TOKENS_BOUND + texts, MAX_OUTPUT_TOKENS);
}

/** US dollars Amazon Transcribe bills for a recording of this length: per second, at least 15 s. */
export function transcribeCost(seconds: number): number {
  const billed = Math.max(TRANSCRIBE_MINIMUM_SECONDS, Math.ceil(seconds));
  return round((billed * TRANSCRIBE_PRICE_PER_MINUTE) / 60);
}

/** One budget's counter: the UTC day it counts and the dollars spent that day (absent before the first call). */
export interface DaySpend {
  day: string | undefined;
  usd: number;
}

/** The app's running-cost figure (ticket 3.33), the writer's AI counter and all apps' running-cost figure, as read. */
export interface AiSpend {
  app: DaySpend;
  writer: DaySpend;
  all: DaySpend;
}

export type SpentBudget = "app-budget" | "writer-budget" | "workshop-budget";

export { utcDay };

/** Spent today: the counter's dollars when it counts today, else 0; a broken counter reads as the whole budget (closed). */
export function spentToday(spend: DaySpend, today: string, budget: number): number {
  if (spend.day !== today) return spend.day !== undefined && spend.day > today ? budget : 0;
  return Number.isFinite(spend.usd) && spend.usd >= 0 ? spend.usd : budget;
}

/**
 * Which budget is spent (the app's running-cost cap, then the writer's AI budget, then all apps' running-cost cap), or
 * undefined when all have room. At or over one, no AI call runs (a cap of 0 stops every call).
 */
export function spentBudget(spend: AiSpend, today: string, caps: AppCostCaps): SpentBudget | undefined {
  if (spentToday(spend.app, today, caps.appUsd) >= caps.appUsd) return "app-budget";
  if (spentToday(spend.writer, today, WRITER_AI_DAILY_BUDGET_USD) >= WRITER_AI_DAILY_BUDGET_USD) return "writer-budget";
  if (spentToday(spend.all, today, caps.allAppsUsd) >= caps.allAppsUsd) return "workshop-budget";
  return undefined;
}
