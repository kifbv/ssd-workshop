/**
 * Ticket 3.37: the input of the builder's `check_page` tool, checked by the PreToolUse hook (./permissions.ts) before the
 * tool runs and again by the tool itself (./page-check.ts). Kept apart from the check so the permission module does not
 * load the browser.
 */

/** The tool's name as Claude Code calls it: in-process MCP server `page`, tool `check_page`. */
export const PAGE_CHECK_SERVER = "page";
export const PAGE_CHECK_TOOL_NAME = "check_page";
export const PAGE_CHECK_TOOL = `mcp__${PAGE_CHECK_SERVER}__${PAGE_CHECK_TOOL_NAME}`;

export const PAGE_ACTION_KINDS = ["click", "type", "hover", "press", "scroll", "wait"] as const;
export type PageActionKind = (typeof PAGE_ACTION_KINDS)[number];

/** One thing to do on the page, in order: on the element a CSS `selector` or its visible `text` finds (the first match). */
export interface PageAction {
  do: PageActionKind;
  selector?: string;
  text?: string;
  /** `type`: what to type in the field (it replaces the field's value). */
  value?: string;
  /** `press`: a key as Playwright names it (Enter, Escape, ArrowLeft, Shift+Tab), on the element or the page. */
  key?: string;
  /** `wait`: milliseconds, at most MAX_WAIT_MS. */
  ms?: number;
}

export interface PageCheckInput {
  actions: PageAction[];
  /** Open the app without its edit link, as a visitor (default: with it, as the app's builder). */
  viewOnly: boolean;
}

export const MAX_PAGE_ACTIONS = 20;
export const MAX_ACTION_TEXT = 500;
export const MAX_WAIT_MS = 5000;
const KEY = /^[A-Za-z0-9+]{1,30}$/;
const ACTION_FIELDS = ["do", "selector", "text", "value", "key", "ms"];

const shortText = (value: unknown): boolean => typeof value === "string" && value !== "" && value.length <= MAX_ACTION_TEXT && !value.includes("\0");

/** The checked input, or why it is refused (said to the agent). Unknown fields are refused. */
export function parsePageCheckInput(input: unknown): { ok: true; input: PageCheckInput } | { ok: false; reason: string } {
  const bad = (reason: string) => ({ ok: false as const, reason });
  if (input === undefined || input === null) return { ok: true, input: { actions: [], viewOnly: false } };
  if (typeof input !== "object" || Array.isArray(input)) return bad("check_page takes an object: { actions?, view_only? }.");
  const fields = input as Record<string, unknown>;
  if (Object.keys(fields).some((name) => name !== "actions" && name !== "view_only")) return bad("check_page takes only actions and view_only.");
  const viewOnly = fields.view_only ?? false;
  if (typeof viewOnly !== "boolean") return bad("view_only must be true or false.");
  const raw = fields.actions ?? [];
  if (!Array.isArray(raw) || raw.length > MAX_PAGE_ACTIONS) return bad(`actions must be a list of at most ${MAX_PAGE_ACTIONS}.`);
  const actions: PageAction[] = [];
  for (const [i, item] of raw.entries()) {
    const n = i + 1;
    if (item === null || typeof item !== "object" || Array.isArray(item)) return bad(`Action ${n} must be an object.`);
    const a = item as Record<string, unknown>;
    if (Object.keys(a).some((name) => !ACTION_FIELDS.includes(name))) return bad(`Action ${n} takes only ${ACTION_FIELDS.join(", ")}.`);
    if (!(PAGE_ACTION_KINDS as readonly unknown[]).includes(a.do)) return bad(`Action ${n}: do must be one of ${PAGE_ACTION_KINDS.join(", ")}.`);
    for (const name of ["selector", "text", "value"]) {
      if (a[name] !== undefined && !shortText(a[name])) return bad(`Action ${n}: ${name} must be a text of 1 to ${MAX_ACTION_TEXT} characters.`);
    }
    if (a.selector !== undefined && a.text !== undefined) return bad(`Action ${n}: give a selector or a text, not both.`);
    const kind = a.do as PageActionKind;
    const target = a.selector !== undefined || a.text !== undefined;
    if ((kind === "click" || kind === "hover" || kind === "type") && !target) return bad(`Action ${n}: ${kind} needs a selector or a text.`);
    if (kind === "type" && a.value === undefined) return bad(`Action ${n}: type needs a value.`);
    if (kind !== "type" && a.value !== undefined) return bad(`Action ${n}: only type takes a value.`);
    if (kind === "press" ? typeof a.key !== "string" || !KEY.test(a.key) : a.key !== undefined) return bad(`Action ${n}: press needs a key such as Enter, Escape or ArrowLeft; other actions take none.`);
    if (kind === "wait") {
      if (target || typeof a.ms !== "number" || !Number.isInteger(a.ms) || a.ms < 0 || a.ms > MAX_WAIT_MS) return bad(`Action ${n}: wait needs ms, a whole number from 0 to ${MAX_WAIT_MS}, and no target.`);
    } else if (a.ms !== undefined) {
      return bad(`Action ${n}: only wait takes ms.`);
    }
    actions.push({
      do: kind,
      ...(typeof a.selector === "string" ? { selector: a.selector } : {}),
      ...(typeof a.text === "string" ? { text: a.text } : {}),
      ...(typeof a.value === "string" ? { value: a.value } : {}),
      ...(typeof a.key === "string" ? { key: a.key } : {}),
      ...(typeof a.ms === "number" ? { ms: a.ms } : {}),
    });
  }
  return { ok: true, input: { actions, viewOnly } };
}
