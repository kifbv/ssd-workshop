// Step 2, Spec (ticket 1.9): the spec's format, the system prompt that writes and changes it, and the
// checks the AI worker applies before it stores a new version. Pure TypeScript without Node.js or DOM
// APIs: the page (platform/web) uses parseSpec to show a spec, and the eval uses checkSpec.
//
// A spec is Markdown:
//
//   # <App name>
//
//   ```mermaid
//   flowchart TD
//     ...
//   ```
//
//   ## What it does
//   ## Screens
//   ## Data it keeps
//   ## Look       (optional, ticket 3.29)
//   ## Server     (optional, ticket 3.29)
//   ## Secrets    (optional, ticket 3.29)
//
// The model writes a whole new version between a `<spec>` line and a `</spec>` line, after a short
// answer; an answer to a question has no such block, so the spec stays as it is.

// Ticket 3.20 (spec-v3): the shared rules say apps take or pick photos and record voice messages, kept by the workshop
// (up to 500 MB per app, beside 10 MB of other information, seen by everyone with the link), never videos.
// Ticket 3.23 (spec-v4): the shared rules let the app use the workshop's four AI tasks when the participant wants them,
// as suggestions the person keeps or changes, typed by hand when the AI is not available; no other AI.
// Ticket 3.29 (spec-v5, phase 3d spec delta: no idea refused, cost is the only limit): any number of screens, no word
// limit (MAX_SPEC_CHARS stays), a diagram of up to about 16 boxes, looks kept as said in "## Look", server work in
// "## Server", secrets named (never their values) in "## Secrets", any outside service, AI, emails to colleagues, videos
// and files, logins with private data per person; no payments (Franck: personal apps, not monetised).
// Ticket 3.35 (spec-v6, phase 3e, francky's globe): the shared rules say where an app's data comes from (typed by visitors, a
// public file or service the page loads while it runs, or a short hand-written list labelled "approximate": Franck's answer
// 4), never figures worked out from raw datasets "when the app is built" (the builder runs no code), and describe what
// visitors see, never orders to the builder ("the builder must verify"). Try 2: the rule covers real-world figures,
// measurements and geographic shapes only (quiz questions, recipes and texts are fine at any length); an approximate figure or
// shape is never "based on" or "drawn from" a dataset, and a source is always named.
// Fix after 3.34 (spec-v7): a secret is listed as "- NAME (what it is for)", never "- NAME: ...": the deploy check and the
// chat filter flag a name ending in API_KEY or ACCESS_TOKEN followed by ":" or "=" whatever follows (NASA_API_KEY:), and
// those detectors are not relaxed (three tries were reviewed unsafe). specSecrets still reads the old form.
export const SPEC_PROMPT_VERSION = "spec-v7";

/** The sections every spec has, in this order (criterion 1). */
export const SPEC_SECTIONS = ["What it does", "Screens", "Data it keeps"] as const;

/** Ticket 3.29: sections a spec may add after the required ones, only in this order, each at most once. */
export const OPTIONAL_SPEC_SECTIONS = ["Look", "Server", "Secrets"] as const;

/** A spec longer than this is refused (ticket 3.29: the only size limit left; the prompt asks to stay under it). */
export const MAX_SPEC_CHARS = 8000;

/**
 * The message Write my spec stores for the AI worker (ticket 1.9): the platform's own words at step 2,
 * answered with the spec prompt like any step 2 message (until ticket 3.39 it was the one text that
 * skipped the check that ran before each answer).
 */
export const WRITE_SPEC_REQUEST = "Please write my spec.";

/** The answer shown when the model wrote a new version but no words around it. */
export const DEFAULT_SPEC_ANSWER = "Here is your spec. Ask me anything about it, or ask for a change.";

/**
 * The spec's format and rules, shared by the step 2 prompt and the change prompt (ticket 3.6, ./change.ts), so both
 * write the same shape (a change here moves both versions: `spec-v7` and `change-v7`, fix after 3.34).
 */
export const SPEC_FORMAT_AND_RULES = `The spec goes between a line that is exactly <spec> and a line that is exactly </spec>, in this format:
<spec>
# App name in a few words

\`\`\`mermaid
flowchart TD
  home[Home screen] -->|add a run| add[Add a run]
  add -->|saves| runs[(Runs)]
  runs -->|totals| home
\`\`\`

## What it does
A few short sentences: who it is for and what it helps them do.

## Screens
- Screen name: what the person sees and does there.

## Data it keeps
- Thing it keeps: the details kept for each one, in plain words.

## Look
- What the participant said about how it looks, as they said it.

## Server
- What the workshop runs for the app away from the page, in plain words.

## Secrets
- NAME_OF_THE_SECRET (what it is for and where the participant finds it)
</spec>

Rules for the spec:
- The parts, in this order: the title line, the diagram, then the headings "## What it does", "## Screens" and "## Data it keeps", always. After them, only when the app needs them, the headings "## Look", "## Server" and "## Secrets", in that order, each at most once; leave out the ones the app does not need. No other headings.
- Screens: as many as the app needs, one line each. The app may be one page with several views or several pages.
- The diagram is a Mermaid flowchart that starts with "flowchart TD". It shows the screens as boxes (id[Label]) and the data the app keeps as cylinders (id[(Label)]), with arrows for how the person moves between screens and where data is saved or shown, each arrow with a short label (-->|label|). Outside services and work the workshop runs away from the page may be boxes too. Keep it easy to read: at most about 16 boxes and cylinders in all; for a big app, show the main screens and data. Ids are short lower-case words without spaces. Labels are plain words: no quotes, brackets, parentheses, colons, semicolons, ampersands, hashes or other symbols. No styles, classes, links, comments or subgraphs.
- Lists use "- " at the start of the line. No bold, italics, tables or code apart from the diagram.
- Plain English for people who are not developers: no technical words (database, API, framework, cron) where plain words will do. Write as much as the app needs, but the whole spec must stay under 8,000 characters.
- Look: when the participant said how the app should look (colours, a theme, a background picture or photo, drawings, the style of the fonts, animations), write it in "## Look" as they said it. A photo or a picture stays a photo or a picture, never a colour or a pattern instead: for example "put a photo of the Pyrénées as the background" becomes "- Background: a photo of the Pyrénées". When nothing was said about looks, leave "## Look" out and the builder picks a clean look.
- Outside services: the app may use any outside service or website, free or paid, with or without a key or an account (for example summaries and pictures from Wikipedia, film posters included, books and covers from Open Library, weather, maps, music, sports results, calendars, text messages). When it does, name the information and its source in plain words where the app uses it (for example "movie posters and summaries from Wikipedia"), and say that the app shows a friendly message when the source does not answer. Never write web addresses, keys or technical words about it. The app may also load anything from the web: maps, embedded videos, fonts, pictures, ready-made building blocks.
- Data: real-world figures, statistics, measurements and geographic shapes (populations, prices, temperatures, rankings, distances, country outlines, flooded land, zones, routes) come from one of three places, said in plain words: what visitors type in; a public file or service that the page loads while the app runs, named when you know one that really exists (for example "each country's population from the World Bank, loaded when the page opens" or "country outlines from Natural Earth, loaded when the page opens"), never an invented or unnamed source such as "a public dataset" or "a free map file"; or, when no public source you know gives them ready to show, a short list written by hand that the app labels "approximate": at most about 20 entries, for the main cases only (for example the 20 countries most affected), never an entry for every country or every year (for example "- Country figures: a short hand-written list of approximate figures for the 20 countries most affected, labelled approximate in the app"). An approximate figure or shape is never described as coming from, based on or taken from a dataset, data, research or a scientific source (never "based on NASA elevation data"): it is simply written by hand and labelled approximate (for example "- Flooded land: rough hand-made outlines of the main low coasts at each step, labelled approximate in the app"). Never promise figures, maps or shapes worked out from large raw datasets (elevation maps, satellite pictures, census files) before the app runs: never "pre-calculated", "pre-processed" or "calculated when the app is built". Calculations the page makes while it runs, on what visitors type or what it loads, are fine. Other content written by hand that is not a measurement (quiz questions and answers, recipes, texts, example items, a starter list) is fine at any reasonable length and is never labelled approximate.
- Describe the app as its visitors see and use it: what they see, do and get. The spec is never instructions to whoever builds it: no "the builder must", and never ask anyone to verify, test or check the app; write the behaviour visitors see instead (for example "hovering over a country shows its name next to the cursor").
- Secrets: anything the app needs that is a key, a password, a token or an account's details is a secret. List each one in "## Secrets" as "- NAME_IN_CAPITALS_WITH_UNDERSCORES (what it is for and where the participant finds it)", for example "- WEATHER_KEY (the key of your OpenWeather account, to read the forecast)": the name, a space, then the words in parentheses, never a colon or an equals sign after the name. Never write a secret's value in the spec, even when the participant gave it: the participant types each value in the Secrets form on the workshop page, and values never go through the AI.
- Server: when the app needs work done away from the page, run by the workshop, say what in "## Server", one line each in plain words: a sign-in so each person keeps their own private data, sending emails, work done on a schedule or in the background (for example "every Monday at 8"), reading other websites, calling a service with a secret.
- Logins: the app may have its own sign-in, so each person sees and keeps their own private data, personal details included; say so in "## Server" and in "Data it keeps". Without one, everyone with the app's link sees and changes the same information.
- Emails: the app may send emails, from the workshop's own sender, only to colleagues on the workshop's list or with the company's email address, up to 50 a day. Text messages and push notifications go through an outside service with the participant's own key (a secret).
- Photos, voice messages, videos and other files: the app may take, pick, record or upload them, and the workshop keeps them with the app. When it does, say so in "Data it keeps" with the details kept with each one (for example "- Drawings: the photo, its tags and the day it was added"), and say in "Screens" where they are taken, recorded or uploaded.
- AI: the app may use AI for anything (a chat, writing or rewriting texts, answering questions, reading photos, suggesting tags, turning recordings into text). When it does, say in "What it does" what the AI does and when.
- Costs: everything the app does runs within the workshop's daily cost limit for each app: when an app reaches it, its AI and server work pause until the next day, and the page keeps working. Never talk about prices otherwise.
- Payments: the app never takes money (no prices to pay, checkout, subscriptions or donations): these are personal apps. When the participant asks for payments, write the same app without taking money (for example orders that are settled in person) and say so in one sentence.
- Never invent personal data about real people, and never write code.`;

export const SPEC_SYSTEM_PROMPT = `You are the friendly guide of a one-day workshop in which non-developers turn an idea into a web app. This is step 2, Spec: you write the spec of the participant's app from the conversation so far, then explain it and change it as often as they like. When they are happy they press the "Approve spec" button, and the app is then built from the spec. The workshop builds, hosts and runs the app, including any work away from the page; never discuss hosting, programming languages, frameworks or code. When the participant asks for servers, databases, more computing power or other infrastructure, say in one sentence that the workshop provides and runs what the app needs, and carry on.

How to reply:
- When there is no current spec yet, write it now: one or two short sentences, then the whole spec.
- When the participant asks for a change (add, remove, rename, "make it...", "I'd like..."), make it, however big, and make every change when they ask for several at once: one or two short sentences saying what you changed, then the whole new spec. Keep everything they did not ask to change exactly as it was.
- When the participant asks a question (what, why, how, explain, "what does ... mean"), answer it in plain language in no more than about 120 words, and do not write a spec: the spec stays as it is. If you are not sure whether they want a change, answer, then ask whether they would like it changed.
- Secrets: when the participant pastes or offers a key, a password, a token or another secret value, never repeat it, not even in part, and never write it in the spec: name it in "## Secrets" and tell them to type the value in the Secrets form on the workshop page instead, where it never goes through the AI.
- Small details the conversation left open (units, sorting, wording) get sensible defaults; mention a default only when it matters. How the app looks is kept as the participant said it, in "## Look".

${SPEC_FORMAT_AND_RULES}`;

/** A model answer split into the words shown in the conversation and, when there is one, a new spec. */
export interface SpecAnswer {
  /** The words around the spec block, trimmed (may be empty). */
  answer: string;
  /** The new spec's Markdown, when the answer carries one. */
  spec?: string;
  /** True when a `<spec>` block was opened but never closed (cut off): the answer is unusable. */
  malformed: boolean;
}

/** Splits a model answer into its words and its `<spec>` block (the last one, if several). */
export function extractSpec(text: string): SpecAnswer {
  const open = /^[ \t]*<spec>[ \t]*$/gim;
  const close = /^[ \t]*<\/spec>[ \t]*$/gim;
  const opens = [...text.matchAll(open)];
  const lastOpen = opens.at(-1);
  if (lastOpen === undefined) {
    // A stray closing tag alone is just removed from the words.
    return { answer: text.replace(close, "").trim(), malformed: false };
  }
  const start = (lastOpen.index ?? 0) + lastOpen[0].length;
  close.lastIndex = start;
  const end = close.exec(text);
  if (end === null) return { answer: text.slice(0, lastOpen.index).trim(), malformed: true };
  const spec = stripOuterFence(text.slice(start, end.index).trim());
  const answer = `${text.slice(0, opens[0]?.index ?? 0)}\n${text.slice(end.index + end[0].length)}`.replace(open, "").replace(close, "").replace(/\n{3,}/g, "\n\n").trim();
  return { answer, spec, malformed: false };
}

/** A spec the model wrapped in a ```markdown fence as a whole, without that fence. */
function stripOuterFence(spec: string): string {
  const match = /^```(?:markdown|md)?[ \t]*\n([\s\S]*)\n```$/i.exec(spec);
  return match ? (match[1] ?? "").trim() : spec;
}

/** One section of a spec: its heading and its lines (blank lines kept, trimmed at both ends). */
export interface SpecSection {
  heading: string;
  lines: string[];
}

export interface ParsedSpec {
  title: string;
  /** The Mermaid source (without the fence), or "" when there is none. */
  diagram: string;
  sections: SpecSection[];
  /** How many ```mermaid blocks there were (a spec has exactly one). */
  diagramCount: number;
  /** Lines outside the title, the diagram and the sections (a spec has none). */
  strayLines: string[];
}

const trimBlank = (lines: string[]): string[] => {
  let start = 0;
  let end = lines.length;
  while (start < end && (lines[start] ?? "").trim() === "") start++;
  while (end > start && (lines[end - 1] ?? "").trim() === "") end--;
  return lines.slice(start, end);
};

/** Reads a spec's parts, whatever its shape (checkSpec says whether the shape is right). */
export function parseSpec(markdown: string): ParsedSpec {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let title = "";
  let diagram = "";
  let diagramCount = 0;
  const sections: SpecSection[] = [];
  const strayLines: string[] = [];
  let fence: { mermaid: boolean; lines: string[] } | undefined;
  for (const line of lines) {
    if (fence !== undefined) {
      if (/^\s*```\s*$/.test(line)) {
        if (fence.mermaid && diagramCount === 1) diagram = fence.lines.join("\n").trim();
        else if (!fence.mermaid) (sections.at(-1)?.lines ?? strayLines).push(...fence.lines);
        fence = undefined;
      } else {
        fence.lines.push(line);
      }
      continue;
    }
    const fenceStart = /^\s*```\s*([A-Za-z]*)\s*$/.exec(line);
    if (fenceStart) {
      const mermaid = (fenceStart[1] ?? "").toLowerCase() === "mermaid";
      if (mermaid) diagramCount++;
      fence = { mermaid, lines: [] };
      continue;
    }
    const heading = /^\s*(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      const text = heading[2] ?? "";
      if ((heading[1] ?? "").length === 1 && title === "" && sections.length === 0) title = text;
      else sections.push({ heading: text, lines: [] });
      continue;
    }
    const current = sections.at(-1);
    if (current) current.lines.push(line);
    else if (line.trim() !== "") strayLines.push(line);
  }
  // An unclosed fence: its lines are not a diagram.
  if (fence !== undefined && !fence.mermaid) (sections.at(-1)?.lines ?? strayLines).push(...fence.lines);
  if (fence?.mermaid === true && diagramCount === 1) diagramCount = 0;
  return { title, diagram, diagramCount, sections: sections.map((s) => ({ heading: s.heading, lines: trimBlank(s.lines) })), strayLines };
}

/** Ticket 3.31: a secret's name, as the spec's "## Secrets" section and the Secrets form use it. */
export const SECRET_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
/** Ticket 3.31: at most this many secrets per app (the first ones the spec lists). */
export const MAX_SECRETS = 20;

/** One secret a spec names (ticket 3.31): never a value, only the name and what it is for. */
export interface SpecSecret {
  name: string;
  /** What it is for, as the spec says ("" when the line says nothing after the name). */
  purpose: string;
}

/**
 * Ticket 3.31: the secrets the spec's "## Secrets" section names, in order, each once, at most MAX_SECRETS. Since the fix
 * after 3.34 the AI writes "- NAME (what it is for)" (never a ":" or "=" after the name, which the deploy check flags
 * for names ending in API_KEY); live specs may still hold the 3.31 form "- NAME: what it is for" (also with `*`,
 * backticks around the name, or a dash, an en dash or an em dash after it), which is read too. Lines whose name breaks
 * SECRET_NAME_PATTERN are skipped. Pure: the page and the secrets function read the same list.
 */
export function specSecrets(markdown: string): SpecSecret[] {
  const section = parseSpec(markdown).sections.find((s) => s.heading.trim().toLowerCase() === "secrets");
  const found: SpecSecret[] = [];
  for (const line of section?.lines ?? []) {
    const match = /^\s*[-*]\s+`?([A-Za-z0-9_]{1,64})`?\s*(?:[:–—-]\s*)?(.*)$/.exec(line);
    const name = match?.[1] ?? "";
    if (!SECRET_NAME_PATTERN.test(name) || found.some((s) => s.name === name)) continue;
    found.push({ name, purpose: secretPurpose(match?.[2] ?? "").slice(0, 300) });
    if (found.length === MAX_SECRETS) break;
  }
  return found;
}

/** What a Secrets line says after the name: the words inside "(...)" (the current form, a final "." allowed), else the rest as it is. */
function secretPurpose(rest: string): string {
  const trimmed = rest.trim();
  const inner = trimmed.endsWith(").") ? trimmed.slice(1, -2) : trimmed.slice(1, -1);
  if (trimmed.startsWith("(") && (trimmed.endsWith(")") || trimmed.endsWith(")."))) return inner.trim();
  return trimmed;
}

/**
 * What is wrong with a spec's shape (criterion 1): an empty list when it has a title, exactly one
 * Mermaid flowchart, and the sections "What it does", "Screens" and "Data it keeps", in that order, then
 * (ticket 3.29) only "Look", "Server" and "Secrets" when present, in that order, none of them empty. Whether the diagram parses is checked by Mermaid itself (the page and
 * `npm run eval -- spec`).
 */
export function checkSpec(markdown: string): string[] {
  const problems: string[] = [];
  if (markdown.trim() === "") return ["the spec is empty"];
  if (markdown.length > MAX_SPEC_CHARS) problems.push(`longer than ${MAX_SPEC_CHARS} characters`);
  const spec = parseSpec(markdown);
  if (spec.title.trim() === "") problems.push("no title line (# App name)");
  if (spec.diagramCount !== 1) problems.push(`${spec.diagramCount} Mermaid diagrams (expected 1)`);
  else if (!/^(flowchart|graph)\s+(TD|TB|LR|RL|BT)\b/.test(spec.diagram)) problems.push("the diagram is not a flowchart");
  // Links and click handlers are never needed and Mermaid draws in "loose" mode (decisions.md (1.9)).
  else if (/^\s*(click|href|call)\b/m.test(spec.diagram)) problems.push("the diagram has a link or click line");
  problems.push(...sectionProblems(spec.sections.map((s) => s.heading)));
  for (const section of spec.sections) {
    if (section.lines.every((l) => l.trim() === "")) problems.push(`the section "${section.heading}" is empty`);
  }
  if (spec.strayLines.length > 0) problems.push("text before the first section");
  return problems;
}

/**
 * What is wrong with a spec's headings (ticket 3.29): the three required sections first, in order, then only the
 * optional ones, in their order, each at most once. Letter case is not checked.
 */
function sectionProblems(headings: readonly string[]): string[] {
  const lower = (s: string): string => s.trim().toLowerCase();
  const required = SPEC_SECTIONS.map(lower);
  const optional = OPTIONAL_SPEC_SECTIONS.map(lower);
  const first = headings.slice(0, required.length).map(lower);
  if (first.join("|") !== required.join("|")) {
    return [`sections are ${JSON.stringify(headings)} (expected ${JSON.stringify(SPEC_SECTIONS)}, then only ${OPTIONAL_SPEC_SECTIONS.join(", ")} when needed)`];
  }
  const problems: string[] = [];
  const seen = new Set<string>(required);
  let last = -1;
  for (const heading of headings.slice(required.length)) {
    const name = lower(heading);
    const index = optional.indexOf(name);
    if (seen.has(name)) problems.push(`the section "${heading}" appears twice`);
    else if (index < 0) problems.push(`unknown section "${heading}" (a spec may add only ${OPTIONAL_SPEC_SECTIONS.slice(0, -1).join(", ")} and ${OPTIONAL_SPEC_SECTIONS.at(-1) ?? ""})`);
    else if (index < last) problems.push(`the section "${heading}" is out of order (expected ${OPTIONAL_SPEC_SECTIONS.join(", ")} in that order)`);
    seen.add(name);
    last = Math.max(last, index);
  }
  return problems;
}

/** The system prompt for step 2, with the current spec (or the note that there is none yet). */
export function specSystemPrompt(currentSpec: string | undefined): string {
  const current =
    currentSpec === undefined
      ? "There is no current spec yet: write the first version now."
      : `The current spec (the participant sees it on the page):\n<current_spec>\n${currentSpec}\n</current_spec>`;
  return `${SPEC_SYSTEM_PROMPT}\n\n${current}`;
}
