// Step 4, change requests (ticket 3.6). Once the app is live, a participant asks for a change in plain English: the AI
// (since ticket 3.39 with no check before it) writes the next version of the spec and a short "What changes" list. The participant then
// presses Build this change (the readiness check runs on that version and a change build is queued, counting one of
// their changes) or Not this one. The model sees the live spec (the version last sent to build) and, while one is open, the
// proposed version, so a later message refines the proposal; the list always compares with the live spec.
// Pure TypeScript: the worker, the eval and the tests share it.
import type { Exchange } from "./answer.js";
import { ANSWER_TEMPERATURE, buildTurns } from "./answer.js";
import type { ModelClient, ModelReply, ModelRequest } from "./model.js";
import { notReadyReasonsList } from "./readiness.js";
import { checkSpec, extractSpec, SPEC_FORMAT_AND_RULES } from "./spec.js";

// Ticket 3.20 (change-v3): only the shared spec rules changed (photos and voice messages, never videos).
// Ticket 3.23 (change-v4): the shared spec rules learned the workshop's four AI tasks, and the list of what cannot be built
// names any other AI.
// Ticket 3.29 (change-v5, phase 3d spec delta): any change, however big, and every change in one message; the shared spec
// rules of spec-v5 (looks kept as said, "## Look", "## Server", "## Secrets", no payments); secret values go to the
// Secrets form; the list may have up to 8 lines.
// Ticket 3.35 (change-v6, phase 3e): the shared rules of spec-v6 (where data comes from, what visitors see); a bug report
// becomes the behaviour visitors should see, its list line starting "Fix: " (English, a marker the builder's change prompt
// receives as it is, 3.36), and a live spec that promises work before the app runs or orders the builder is rewritten.
// Try 3 (still change-v6, unmerged): a fix says what visitors see, not how the app works it out.
// Fix after 3.34 (change-v7): the shared rules of spec-v7 (a secret listed as "- NAME (what it is for)"); a live spec's
// Secrets entries in the old "- NAME: ..." form are rewritten in the new form with the change and listed.
export const CHANGE_PROMPT_VERSION = "change-v7";
/** A whole spec (up to 8,000 characters and the diagram), a few sentences and the list (ticket 3.29: was 3,500). */
export const CHANGE_MAX_TOKENS = 5000;
/** At most this many "What changes" lines are kept, each cut to CHANGE_LINE_CHARS characters on one line (ticket 3.29: was 5). */
export const MAX_CHANGE_LINES = 8;
export const CHANGE_LINE_CHARS = 160;

/**
 * The message Build this change stores for the AI worker (ticket 3.6), at step `building` and marked with
 * `request: "change-build"`, an attribute only that route writes (a participant's own message never has it): the worker
 * runs the readiness check on the proposed version for exactly this text with that mark, never for a participant's text.
 */
// Ticket 3.8: the text lives with the phase 3 texts, so the step 4 page can recognise the request in flight.
export { CHANGE_BUILD_REQUEST } from "../workshop/texts.js";

/** The reply when the check passes: the change build is queued in the same transaction. */
export const CHANGE_READY_REPLY = "Your change is ready to build. The build is starting now: the AI changes your app to match the new spec.";

/** The neutral reply when the check could not be made (model error, unreadable answer, a queue failure). */
export const CHANGE_FAILURE_REPLY = "Sorry, the check of your change did not work this time. Please press Build this change again.";

/** The reply when the check fails: its reasons as a short list, and what to do next (plain text). */
export function changeNotReadyReply(reasons: readonly string[]): string {
  return [
    "This change cannot be built yet:",
    ...notReadyReasonsList(reasons),
    "Ask me to change it (or answer the open question), then press Build this change again. Your live app stays as it is.",
  ].join("\n");
}

export const CHANGE_SYSTEM_PROMPT = `You are the friendly guide of a one-day workshop in which non-developers turn an idea into a web app. The participant's app is already live, and the live spec below is the version they last sent to build. This is step 4, Live: they ask for changes in plain words. For each request you write the next version of the spec and a short list of what changes. They then press "Build this change" (or "Not this one"), and the app is changed to match the new spec, keeping everything else as it is. The workshop builds, hosts and runs the app, including any work away from the page; never discuss hosting, programming languages, frameworks or code. When the participant asks for servers, databases, more computing power or other infrastructure, say in one sentence that the workshop provides and runs what the app needs, and carry on.

How to reply:
- When the participant asks for a change (add, remove, rename, "make it...", "I'd like..."), make it, however big: one or two short sentences saying what you changed, then the whole new spec, then the list of what changes. When they ask for several changes in one message, make them all. When there is a proposed spec, the participant is refining it: start from the proposed spec; otherwise start from the live spec. Keep everything they did not ask to change exactly as it was.
- The list of what changes compares the new spec with the live spec: one to eight short lines, each starting with "- " and at most 15 words, in plain words for the participant, for example "- Adds a weekly chart to the home screen". Never list something that stays the same.
- When the participant reports something that does not work as they expect (a bug: "the tooltip shows the wrong country", "the button does nothing", "the total is wrong"), write in the spec the behaviour visitors should see, plainly (sharpen the sentence that describes it and keep the rest as it was), and start its line in the list with "Fix: " followed by what visitors should see, for example "- Fix: the tooltip names the country under the cursor". Say what visitors see, not how the app works it out. Keep "Fix: " in English whatever language the rest is in. Only a bug report gets "Fix: "; a new feature or a new look never does. As everywhere in the spec, never ask anyone to verify, test or check the app.
- When the live spec promises figures worked out before the app runs, or gives orders to the builder, rewrite those sentences by the rules below (what visitors see; data typed in, loaded while the app runs, or labelled approximate) as part of the change, and add a line for it to the list.
- When the live spec lists a secret in "## Secrets" with a colon or an equals sign after its name (the old form, for example "- WEATHER_KEY: the key of your OpenWeather account"), rewrite each such line in the form below ("- WEATHER_KEY (the key of your OpenWeather account)"), keeping the name and the words, as part of the change, and add the line "- Tidies how the secrets are listed" to the list.
- When they ask a question (what, why, how, explain), answer it in plain language in no more than about 120 words, without a spec or a list: nothing changes.
- When they ask the app to take money, say in one sentence that these are personal apps that never take money, and make the same change without payments.
- Secrets: when the participant pastes or offers a key, a password, a token or another secret value, never repeat it, not even in part, and never write it in the spec: name it in "## Secrets" and tell them to type the value in the Secrets form on the workshop page instead, where it never goes through the AI.
- Small details they leave open (units, sorting, wording) get sensible defaults; mention a default only when it matters. How the app looks is kept as the participant said it, in "## Look": a photo they ask for stays a photo, never a colour.

${SPEC_FORMAT_AND_RULES}

The list of what changes goes right after the spec, between a line that is exactly <changes> and a line that is exactly </changes>:
<changes>
- Adds a weekly chart to the home screen
</changes>`;

/** The change prompt with the live spec and, while one is open, the proposed version. */
export function changeSystemPrompt(liveSpec: string, proposedSpec: string | undefined): string {
  const live = `The live spec (the spec last sent to build):\n<live_spec>\n${liveSpec}\n</live_spec>`;
  const proposed =
    proposedSpec === undefined
      ? "There is no proposed spec: start from the live spec."
      : `The proposed spec (the participant has not built it yet and may be refining it):\n<proposed_spec>\n${proposedSpec}\n</proposed_spec>`;
  return `${CHANGE_SYSTEM_PROMPT}\n\n${live}\n\n${proposed}`;
}

/** The answer call's request (also used by tests and evals). */
export function changeRequest(history: readonly Exchange[], text: string, liveSpec: string, proposedSpec: string | undefined): ModelRequest {
  return { system: changeSystemPrompt(liveSpec, proposedSpec), messages: buildTurns(history, text), maxTokens: CHANGE_MAX_TOKENS, temperature: ANSWER_TEMPERATURE };
}

/** One line of plain text: control characters and runs of spaces become one space, cut to `max`. */
function oneLine(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\s]+/g, " ").trim().slice(0, max);
}

/** The `<changes>` block (the last one) taken out of a model answer: its lines and the text without it. */
export function extractChanges(text: string): { rest: string; lines?: string[]; malformed: boolean } {
  const open = /^[ \t]*<changes>[ \t]*$/gim;
  const close = /^[ \t]*<\/changes>[ \t]*$/gim;
  const lastOpen = [...text.matchAll(open)].at(-1);
  if (lastOpen === undefined) return { rest: text.replace(close, ""), malformed: false };
  const start = (lastOpen.index ?? 0) + lastOpen[0].length;
  close.lastIndex = start;
  const end = close.exec(text);
  if (end === null) return { rest: text.slice(0, lastOpen.index), malformed: true };
  const lines = text
    .slice(start, end.index)
    .split("\n")
    .map((line) => /^\s*[-*•]\s+(.*)$/.exec(line)?.[1])
    .filter((line): line is string => line !== undefined)
    .map((line) => oneLine(line, CHANGE_LINE_CHARS))
    .filter((line) => line !== "")
    .slice(0, MAX_CHANGE_LINES);
  const rest = `${text.slice(0, lastOpen.index)}\n${text.slice(end.index + end[0].length)}`.replace(open, "").replace(close, "");
  return { rest, lines, malformed: false };
}

export interface ChangeAnswer extends ModelReply {
  /** The shown words (no spec, no list). */
  text: string;
  promptVersion: string;
  historyCount: number;
  /** A new proposed version and its "What changes" list; absent when the answer changes nothing (a question). */
  spec?: string;
  whatChanges?: string[];
}

const fail = (name: string, message: string): Error => Object.assign(new Error(message), { name });

/**
 * A change answer: the shown words and, when there is one, the new spec with its list. A cut-off block, a spec of the
 * wrong shape, a spec without a list (or with an empty one), or no words at all is an error: the worker then ends the
 * message with the neutral failure reply and nothing changes. A list without a spec is dropped.
 */
export function readChangeAnswer(text: string): { text: string; spec?: string; whatChanges?: string[] } {
  const changes = extractChanges(text);
  if (changes.malformed) throw fail("MalformedChange", "the changes block is not closed");
  const { answer, spec, malformed } = extractSpec(changes.rest);
  if (malformed) throw fail("MalformedSpec", "the spec block is not closed");
  if (spec === undefined) {
    if (answer === "") throw fail("EmptyAnswer", "empty answer");
    return { text: answer };
  }
  if (checkSpec(spec).length > 0) throw fail("MalformedSpec", "the spec has the wrong shape");
  if (changes.lines === undefined || changes.lines.length === 0) throw fail("MalformedChange", "a new spec without its list of changes");
  return { text: answer === "" ? DEFAULT_CHANGE_ANSWER : answer, spec, whatChanges: changes.lines };
}

/** Shown when the model wrote a new version but no words around it. */
export const DEFAULT_CHANGE_ANSWER = "Here is your change. Press Build this change to build it, or Not this one to keep your app as it is.";

/** One change answer call: the live spec, the proposal (if open), the answered exchanges and the new message. */
export async function answerChange(
  model: ModelClient,
  history: readonly Exchange[],
  text: string,
  liveSpec: string,
  proposedSpec: string | undefined,
  signal?: AbortSignal,
): Promise<ChangeAnswer> {
  const request = changeRequest(history, text, liveSpec, proposedSpec);
  const reply = await model.converse(request, signal);
  const read = readChangeAnswer(reply.text);
  return {
    ...reply,
    text: read.text,
    promptVersion: CHANGE_PROMPT_VERSION,
    historyCount: request.messages.length - 1,
    ...(read.spec === undefined ? {} : { spec: read.spec }),
    ...(read.whatChanges === undefined ? {} : { whatChanges: read.whatChanges }),
  };
}
