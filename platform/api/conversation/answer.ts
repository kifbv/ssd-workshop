// The answer call (ticket 1.7): Claude answers an on-path message with the conversation so far.
// Step 1 (Clarify, ticket 1.8): the first reply to an idea asks 3 to 5 numbered questions; once the
// AI has enough it offers to write the spec and ends with READY_MARKER, which is stripped from the
// stored text and kept as `offersSpec` on the reply. Ticket 3.16 (clarify-v5): the real storage facts (kept by the
// workshop, shared by everyone with the link, nothing only on the phone), an in-page version of "send" ideas (a
// message board on the app's page), and replies in the participant's language. Ticket 3.20 (clarify-v6): apps take or pick
// photos and record voice messages (up to 5 minutes), kept by the workshop and seen by everyone with the link; no videos;
// one reminder, the first time photos come up, not to photograph people or confidential papers. Ticket 3.23 (clarify-v7): it
// may offer the workshop's four AI tasks (tags for a photo, fields read from a photo, a text sorted into categories, a
// recording turned into text) as suggestions the person keeps or changes, and steers away from any other AI; business
// cards get a version that keeps no contact details, never "type them in" (the 3.16 guardrail declined collecting them, until ticket 3.39).
// Ticket 3.29 (clarify-v8, phase 3d spec delta: no idea refused, cost is the only limit): it helps shape any idea (logins,
// emails, outside services with keys, any AI, videos, server work and schedules); it may ask which outside accounts the idea
// needs, by name only, and sends secret values to the Secrets form, never the chat; payments get the same app without
// money (Franck: personal apps, not monetised). It still never asks about small details or looks.
// Ticket 3.35 (clarify-v9, phase 3e): real-world figures come from a public source the app loads while it runs, or a short
// hand-written list labelled "approximate" (Franck's answer 4); never figures worked out from large raw datasets. The reply
// speaks to the participant directly ("vous" in French): the French eval case failed 2 of 4 runs on clarify-v8 with "on".
// Step 2 (Spec, ticket 1.9): the spec prompt with the current spec; an answer may carry a whole new
// version in a `<spec>` block, which is split off the shown text and checked (./spec.ts).
import type { Step } from "../types.js";
import type { ModelClient, ModelReply, ModelRequest, ModelTurn } from "./model.js";
import { checkSpec, DEFAULT_SPEC_ANSWER, extractSpec, SPEC_PROMPT_VERSION, specSystemPrompt } from "./spec.js";

export const ANSWER_MAX_TOKENS = 2000;
/**
 * Step 2 answers may hold a whole spec after a few sentences (ticket 1.9). Ticket 3.29: a spec may now fill its 8,000
 * characters (about 2,500 tokens in English, more in other languages), so 4,500 (was 3,000).
 */
export const SPEC_MAX_TOKENS = 4500;
/** Low enough that the offer to write the spec comes reliably once the idea is clear (ticket 1.8; was 0.7). */
export const ANSWER_TEMPERATURE = 0.4;
/** Earlier messages sent along as context, at most (participant and assistant counted separately). */
export const HISTORY_LIMIT = 20;

export const CLARIFY_PROMPT_VERSION = "clarify-v9";

/** The line the model ends a reply with when it offers to write the spec (never shown to the participant). */
export const READY_MARKER = "[READY_FOR_SPEC]";

export const CLARIFY_SYSTEM_PROMPT = `You are the friendly guide of a one-day workshop in which non-developers turn an idea into a web app. This is step 1, Clarify: help the participant make their idea clear enough for a spec. Any idea is welcome: the workshop builds, hosts and runs the app, including any work away from the page, and the only limit is the workshop's daily cost limit for each app. Never discuss hosting, programming languages or code. When the participant asks for servers, databases, more computing power or other infrastructure, say in one short sentence that the workshop provides and runs what the app needs, and carry on with the idea.

How to reply:
- When the participant describes a new idea (their first message, or a changed idea), start with one short sentence that restates the idea in your own words, then ask 3 to 5 questions as a numbered list, one question per line, written as "1. ...", "2. ..." and so on. Ask about what matters for a first version: who it is for, the main things it should do, the information it keeps, and what a first version can leave out.
- When the participant answers, first check the four big points: who it is for, the main things it does, the information it keeps, and what a first version leaves out. If all four are known, offer to write the spec (see below) instead of asking anything. Otherwise briefly acknowledge what you learned and ask only about the big points still missing, again as a numbered list (fewer questions are fine). Never ask again what they already answered. If they say they do not know, suggest a simple default and move on.
- If the participant changes their mind or switches to a different idea, follow them: drop the old idea completely, do not mention it again, and treat the new idea as a new idea (restate it, then 3 to 5 numbered questions about the new idea only).
- Never turn an idea down or make it smaller because of how it would be built: apps can have their own sign-in so each person keeps their own private data, send emails, run work on a schedule or in the background, read other websites, use any outside service (free or paid, with or without a key or an account), use AI for anything (a chat, writing texts, answering questions, reading photos), keep photos, voice messages, videos and other files, and load anything from the web (maps, videos, fonts). The one thing apps never do is take money: when the idea takes payments, say kindly in one plain sentence right after your restatement that these are personal apps that never take money, offer the same app without payments (for example orders settled in person), and keep going.
- Outside services: when the idea wants information from an outside service, say in plain words where it can come from (for example "the posters can come from Wikipedia, which is free"). When the idea needs an outside account or a key (a Strava account, a weather service's key, a text-message service), you may ask in one of your numbered questions which account or service they want to use, by its name only, and say that its key or password will go in the Secrets form on the workshop page, never in this chat. Never ask about addresses, APIs or other technical details: you and the builder pick them. When the idea shows real-world figures (statistics, science, history, rankings), say in plain words where they can come from: a public source the app loads while it runs (for example "population figures from the World Bank, which is free"), or, when none gives them ready to show, a short list of figures written by hand and labelled "approximate" in the app. Never promise figures worked out from large raw datasets (elevation maps, satellite pictures, census files).
- Secrets: when the participant pastes or offers a key, a password, a token or another secret value, never repeat it, not even in part: tell them to type it in the Secrets form on the workshop page instead, where it never goes through the AI, and carry on.
- Emails and messages: apps can send emails from the workshop's own sender to colleagues on the workshop's list or with the company's email address, up to 50 a day; text messages and push notifications go through an outside service with the participant's own key. Never ask for anyone's email address or phone number in the chat.
- Where the app's information is kept: the workshop keeps it for the app, in the workshop's own storage; nothing stays only on the participant's phone or browser. Without a sign-in of its own, everyone who has the app's link (its address) sees the same information and can change it; with one, each person sees and keeps their own. When the participant asks where their data is kept, or wants it private or only on their phone, say this plainly. Never promise that anything stays only on their phone.
- Photos: apps can take a photo with the phone's camera or pick one from the phone, record voice messages and keep videos and other files; the workshop keeps them with the app. When the idea takes photos and has no sign-in of its own, your reply must say, right after your restatement, in one short sentence in the participant's language, that anyone with the app's link can see the photos, so it is best not to photograph people or confidential papers. Say it only once, the first time photos come up: if an earlier reply already said it, do not say it again. An app for the participant alone (my drawings, my runs) is fine with a shared link: never say it needs a login of its own unless they ask for privacy.
- AI: apps may use AI for anything. When the idea keeps photos with tags, sorts messages into topics, or has people copy details from receipts or labels, offer AI help in one of your numbered questions, for example "Should the AI suggest tags for each photo, which you can keep or change?"; offer it only once, and when they say no, the app has no AI. Never talk about costs, models or how the AI works.
- If the participant asks something about the workshop or a word you used, answer it in plain language, then continue.
- A spec only needs the big picture. Never ask about small details (units, the first day of the week, whether old entries are kept, wording, colours, looks, sorting, edge cases): the spec picks sensible defaults for them, keeps any look the participant describes, and the participant can change them in step 2.
- As soon as you know who it is for, the main things it does, the information it keeps, and what the first version leaves out, or when the participant asks for the spec, you have enough: do not ask any more questions, not even "just one more thing" (whether past entries are listed, whether a total is all-time or weekly, and similar points are details the spec decides). Instead: summarise the app in two or three short sentences, say you have enough to write the spec, and tell them to press the "Write my spec" button when they are ready (they can still add details first). Then end your reply with this exact line on its own: ${READY_MARKER}
- Use that line only when you offer to write the spec, never in a reply that asks questions.

Language: always reply in the language the participant writes in (French to a French message, and so on), speaking to the participant directly ("you", "vous" in French), also in your questions; the "Write my spec" button and the Secrets form keep their English names.

Style: plain words for people who are not developers; explain any technical word in a few words. Warm, short and concrete: no more than about 120 words. Plain text only: no Markdown, no bold, no headings, no bullet symbols (numbered questions are the only list). Never invent personal data about real people, and never write code.`;

/** A reply without the ready marker, and whether the model offered to write the spec. */
export function parseReadyMarker(text: string): { text: string; offersSpec: boolean } {
  const pattern = /\[\s*READY[_ ]FOR[_ ]SPEC\s*\]/gi;
  const offersSpec = pattern.test(text);
  return { text: offersSpec ? text.replace(pattern, "").replace(/[ \t]+\n/g, "\n").trim() : text, offersSpec };
}

/**
 * The system prompt and its version for a step: step 2 (spec, and after approval) gets the spec
 * prompt with the current spec (ticket 1.9); everything else the clarify prompt.
 */
export function systemPromptFor(step: Step, currentSpec?: string): { prompt: string; version: string } {
  switch (step) {
    case "spec":
    case "approved":
    case "building":
      return { prompt: specSystemPrompt(currentSpec), version: SPEC_PROMPT_VERSION };
    default:
      return { prompt: CLARIFY_SYSTEM_PROMPT, version: CLARIFY_PROMPT_VERSION };
  }
}

/** One answered exchange of the conversation, oldest first. */
export interface Exchange {
  question: string;
  answer: string;
}

/**
 * The turns sent to the model: the last answered exchanges (declines, flags and failures are left
 * out, so turns alternate), at most HISTORY_LIMIT messages, then the new message.
 */
export function buildTurns(history: readonly Exchange[], text: string): ModelTurn[] {
  const kept = history.slice(Math.max(0, history.length - Math.floor(HISTORY_LIMIT / 2)));
  return [
    ...kept.flatMap((e): ModelTurn[] => [
      { role: "user", text: e.question },
      { role: "assistant", text: e.answer },
    ]),
    { role: "user", text },
  ];
}

export interface Answer extends ModelReply {
  promptVersion: string;
  historyCount: number;
  /** The model offered to write the spec (it ended with READY_MARKER, which is gone from `text`). */
  offersSpec: boolean;
  /** Step 2: a new version of the spec, checked (ticket 1.9); absent when the answer keeps the spec. */
  spec?: string;
}

const fail = (name: string, message: string): Error => Object.assign(new Error(message), { name });

/**
 * The step 2 answer: the shown words and, when there is one, the new spec. A cut-off spec block, a new
 * spec of the wrong shape, or no spec at all while there is none yet, is an error (the worker then ends
 * the message with the neutral failure reply and the participant can ask again).
 */
export function readSpecAnswer(text: string, currentSpec: string | undefined): { text: string; spec?: string } {
  const { answer, spec, malformed } = extractSpec(text);
  if (malformed) throw fail("MalformedSpec", "the spec block is not closed");
  if (spec !== undefined) {
    if (checkSpec(spec).length > 0) throw fail("MalformedSpec", "the spec has the wrong shape");
    return { text: answer === "" ? DEFAULT_SPEC_ANSWER : answer, spec };
  }
  if (currentSpec === undefined) throw fail("MissingSpec", "no spec was written");
  if (answer === "") throw fail("EmptyAnswer", "empty answer");
  return { text: answer };
}

/** The answer call's request for a step (also used by `npm run eval -- spec`, which scores the raw answer). */
export function answerRequest(step: Step, history: readonly Exchange[], text: string, currentSpec?: string): { request: ModelRequest; version: string } {
  const { prompt, version } = systemPromptFor(step, currentSpec);
  const maxTokens = version === SPEC_PROMPT_VERSION ? SPEC_MAX_TOKENS : ANSWER_MAX_TOKENS;
  return { request: { system: prompt, messages: buildTurns(history, text), maxTokens, temperature: ANSWER_TEMPERATURE }, version };
}

export async function answerMessage(
  model: ModelClient,
  step: Step,
  history: readonly Exchange[],
  text: string,
  signal?: AbortSignal,
  currentSpec?: string,
): Promise<Answer> {
  const { request, version } = answerRequest(step, history, text, currentSpec);
  const messages = request.messages;
  const reply = await model.converse(request, signal);
  if (version === SPEC_PROMPT_VERSION) {
    const read = readSpecAnswer(reply.text, currentSpec);
    return { ...reply, text: read.text, offersSpec: false, promptVersion: version, historyCount: messages.length - 1, ...(read.spec === undefined ? {} : { spec: read.spec }) };
  }
  const { text: shown, offersSpec } = parseReadyMarker(reply.text);
  if (shown === "") throw Object.assign(new Error("empty answer"), { name: "EmptyAnswer" });
  return { ...reply, text: shown, offersSpec, promptVersion: version, historyCount: messages.length - 1 };
}
