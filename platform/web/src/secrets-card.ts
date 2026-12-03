// The Secrets card on the page (ticket 3.31), one per screen (step 2 `spec-`, step 4 `live-`). The rules live in
// ./secrets-view.ts; this file builds the rows with textContent only. A value is read from its password field once,
// the field is cleared at once (before the answer), and the value is sent with PUT and then dropped: it never goes into
// storage, an attribute, the console or any other element.
import type { ApiAnswer, Tone } from "./flow.js";
import {
  SECRETS_CARD_TEXTS,
  secretChangeResult,
  secretControlLabel,
  secretPath,
  secretRowView,
  secretsKey,
  secretsResult,
  type SecretRow,
} from "./secrets-view.js";

type Call = (method: "GET" | "PUT" | "DELETE", path: string, body?: Record<string, unknown>) => Promise<ApiAnswer>;

interface RowParts {
  li: HTMLLIElement;
  purpose: HTMLParagraphElement;
  status: HTMLParagraphElement;
  note: HTMLParagraphElement;
  field: HTMLDivElement;
  input: HTMLInputElement;
  save: HTMLButtonElement;
  cancel: HTMLButtonElement;
  actions: HTMLDivElement;
  replace: HTMLButtonElement;
  remove: HTMLButtonElement;
  confirm: HTMLDivElement;
  question: HTMLParagraphElement;
  yes: HTMLButtonElement;
}

export interface SecretsCard {
  /** Reads the list and shows the card when it has rows (hidden otherwise). */
  load(): Promise<void>;
  /** Hides the card (the spec names no secret). */
  hide(): void;
  /** Hides the card and empties every field and row (sign-out, another person). */
  forget(): void;
}

function button(label: string, className: string, busyLabel?: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = className;
  b.textContent = label;
  if (busyLabel !== undefined) b.dataset["busyLabel"] = busyLabel;
  return b;
}

export function createSecretsCard(prefix: "spec" | "live", deps: { call: Call; onSignedOut: () => void }): SecretsCard {
  const byId = <T extends HTMLElement>(id: string): T => {
    const element = document.getElementById(id);
    if (!element) throw new Error(`#${id} is missing`);
    return element as T;
  };
  const card = byId(`${prefix}-secrets`);
  const list = byId(`${prefix}-secrets-list`);
  const message = byId(`${prefix}-secrets-message`);
  let rows: SecretRow[] = [];
  let key = "";
  const parts = new Map<string, RowParts>();
  const replacing = new Set<string>();
  let confirming: string | null = null;
  let round = 0;

  const say = (text: string, tone: Tone): void => {
    message.dataset["tone"] = tone;
    message.textContent = text;
  };

  async function busy(b: HTMLButtonElement, work: () => Promise<void>): Promise<void> {
    const label = b.textContent ?? "";
    b.disabled = true;
    b.setAttribute("aria-busy", "true");
    b.textContent = b.dataset["busyLabel"] ?? label;
    try {
      await work();
    } finally {
      b.disabled = false;
      b.removeAttribute("aria-busy");
      b.textContent = label;
    }
  }

  function renderRow(row: SecretRow): void {
    const p = parts.get(row.name);
    if (p === undefined) return;
    const v = secretRowView(row, replacing.has(row.name));
    p.purpose.textContent = row.purpose;
    p.purpose.hidden = row.purpose === "";
    p.status.textContent = v.status;
    p.status.dataset["set"] = row.setAt === null ? "false" : "true";
    p.note.textContent = v.note ?? "";
    p.note.hidden = v.note === undefined;
    p.field.hidden = !v.showField;
    if (!v.showField) p.input.value = "";
    p.cancel.hidden = !v.showCancel;
    p.replace.hidden = !v.showReplace;
    p.remove.hidden = row.setAt === null;
    p.actions.hidden = p.replace.hidden && p.remove.hidden;
    p.confirm.hidden = confirming !== row.name;
  }

  function makeRow(name: string): RowParts {
    const li = document.createElement("li");
    li.className = "secret-row";
    li.dataset["name"] = name;
    const title = document.createElement("p");
    title.className = "secret-name";
    const code = document.createElement("code");
    code.textContent = name;
    title.append(code);
    const purpose = document.createElement("p");
    purpose.className = "help";
    const status = document.createElement("p");
    status.className = "secret-status";
    const note = document.createElement("p");
    note.className = "help";

    const field = document.createElement("div");
    field.className = "secret-field";
    const inputId = `${prefix}-secret-${name}`;
    const label = document.createElement("label");
    label.htmlFor = inputId;
    label.textContent = `Value of ${name}`;
    const input = document.createElement("input");
    input.id = inputId;
    input.type = "password";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("autocapitalize", "off");
    input.maxLength = 4096;
    const fieldButtons = document.createElement("div");
    fieldButtons.className = "proposal-buttons";
    const save = button("Save", "primary", "Saving…");
    save.setAttribute("aria-label", secretControlLabel("Save", name));
    const cancel = button("Cancel", "secondary");
    cancel.setAttribute("aria-label", secretControlLabel("Cancel replacing", name));
    fieldButtons.append(save, cancel);
    field.append(label, input, fieldButtons);

    const actions = document.createElement("div");
    actions.className = "proposal-buttons";
    const replace = button("Replace", "secondary");
    replace.setAttribute("aria-label", secretControlLabel("Replace", name));
    const remove = button("Remove", "secondary");
    remove.setAttribute("aria-label", secretControlLabel("Remove", name));
    actions.append(replace, remove);

    const confirm = document.createElement("div");
    confirm.className = "notice link-confirm";
    confirm.setAttribute("role", "group");
    const question = document.createElement("p");
    question.id = `${prefix}-secret-${name}-question`;
    question.tabIndex = -1;
    question.textContent = SECRETS_CARD_TEXTS.confirm(name);
    confirm.setAttribute("aria-labelledby", question.id);
    const confirmButtons = document.createElement("div");
    confirmButtons.className = "proposal-buttons";
    const yes = button("Yes, remove", "primary", "Removing…");
    yes.setAttribute("aria-label", secretControlLabel("Yes, remove", name));
    const no = button("Cancel", "secondary");
    no.setAttribute("aria-label", secretControlLabel("Keep", name));
    confirmButtons.append(yes, no);
    confirm.append(question, confirmButtons);

    li.append(title, purpose, status, note, field, actions, confirm);
    const rowParts: RowParts = { li, purpose, status, note, field, input, save, cancel, actions, replace, remove, confirm, question, yes };

    const rowOf = (): SecretRow | undefined => rows.find((r) => r.name === name);
    const submit = (): void => {
      // Read once, clear at once: the value is not left in the field while the request is on its way.
      const value = input.value;
      if (value.trim() === "") {
        say(SECRETS_CARD_TEXTS.empty, "error");
        input.focus();
        return;
      }
      input.value = "";
      message.textContent = "";
      void busy(save, async () => {
        const result = secretChangeResult(await deps.call("PUT", secretPath(name), { value }));
        if (result.kind === "done") {
          updateRow(name, result.setAt);
          replacing.delete(name);
          say(SECRETS_CARD_TEXTS.saved, "info");
        } else if (result.kind === "signed-out") deps.onSignedOut();
        else say(result.message, "error");
        const row = rowOf();
        if (row !== undefined) renderRow(row);
      });
    };
    save.addEventListener("click", submit);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        submit();
      }
    });
    cancel.addEventListener("click", () => {
      replacing.delete(name);
      input.value = "";
      const row = rowOf();
      if (row !== undefined) renderRow(row);
      replace.focus();
    });
    replace.addEventListener("click", () => {
      replacing.add(name);
      confirming = null;
      message.textContent = "";
      for (const row of rows) renderRow(row);
      input.focus();
    });
    remove.addEventListener("click", () => {
      confirming = name;
      message.textContent = "";
      for (const row of rows) renderRow(row);
      question.focus();
    });
    no.addEventListener("click", () => {
      confirming = null;
      const row = rowOf();
      if (row !== undefined) renderRow(row);
      remove.focus();
    });
    yes.addEventListener("click", () => {
      void busy(yes, async () => {
        const result = secretChangeResult(await deps.call("DELETE", secretPath(name)));
        confirming = null;
        if (result.kind === "done") {
          replacing.delete(name);
          updateRow(name, null);
          say(SECRETS_CARD_TEXTS.removed, "info");
        } else if (result.kind === "signed-out") deps.onSignedOut();
        else say(result.message, "error");
        const row = rowOf();
        if (row !== undefined) renderRow(row);
      });
    });
    return rowParts;
  }

  /** A saved or removed secret: its new date; a removed one the spec no longer names leaves the list. */
  function updateRow(name: string, setAt: string | null): void {
    rows = rows.flatMap((r) => (r.name !== name ? [r] : setAt === null && !r.inSpec ? [] : [{ ...r, setAt }]));
    showRows(rows);
  }

  function showRows(next: SecretRow[]): void {
    rows = next;
    key = secretsKey(next);
    for (const [name, p] of parts) {
      if (!next.some((r) => r.name === name)) {
        p.input.value = "";
        p.li.remove();
        parts.delete(name);
        replacing.delete(name);
        if (confirming === name) confirming = null;
      }
    }
    for (const row of next) if (!parts.has(row.name)) parts.set(row.name, makeRow(row.name));
    const ordered = next.map((r) => parts.get(r.name)?.li).filter((li): li is HTMLLIElement => li !== undefined);
    // Re-append only when the order changed, so a focused field keeps its focus.
    if (ordered.length !== list.children.length || ordered.some((li, i) => list.children[i] !== li)) list.replaceChildren(...ordered);
    for (const row of next) renderRow(row);
    card.hidden = next.length === 0;
  }

  function clearAll(): void {
    for (const p of parts.values()) p.input.value = "";
    parts.clear();
    replacing.clear();
    confirming = null;
    rows = [];
    key = "";
    list.replaceChildren();
    message.textContent = "";
  }

  return {
    async load() {
      const mine = ++round;
      const result = secretsResult(await deps.call("GET", "/api/secrets"));
      if (mine !== round) return;
      if (result.kind === "signed-out") {
        deps.onSignedOut();
        return;
      }
      if (result.kind === "show") {
        if (!card.hidden) say(result.message, result.tone);
        return;
      }
      if (secretsKey(result.secrets) === key && !card.hidden) return;
      showRows(result.secrets);
    },
    hide() {
      round++;
      card.hidden = true;
    },
    forget() {
      round++;
      clearAll();
      card.hidden = true;
    },
  };
}
