// Ticket 3.31: does a participant's text hold a key, a password or a token? The conversation routes refuse such a
// message before anything is stored or sent to a model (the 3.29 gap: "a key typed in the chat reaches the AI and the
// conversation table"), and tell the participant to use the Secrets form instead. Pure TypeScript, no Node.js APIs.
//
// Every pattern runs on text a participant chose, so each one is linear (see .claude/rules/platform.md): a variable run
// starts only where it begins (a lookbehind), and two runs of the same characters never sit side by side.
import { keysIn } from "../build/check.js";

/** Why a text was judged to hold a secret value (logged as is: never the value). */
export type SecretKind = "code-key" | "known-prefix" | "private-key" | "url-credentials" | "password" | "token";

/**
 * Keys whose start says what they are (`sk-...` for several AI services, `sk_live_...`, AWS `AKIA...`, GitHub `ghp_...`,
 * Slack `xoxb-...`, Google `AIza...`, GitLab `glpat-...`, a JSON Web Token `eyJ...`). Each starts at a fixed prefix after
 * a character that cannot be part of the key.
 */
const KNOWN_PREFIXES: readonly RegExp[] = [
  /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{16,}/,
  /(?<![A-Za-z0-9_-])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/,
  /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/,
  /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{20,}/,
  /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{20,}/,
  /(?<![A-Za-z0-9-])xox[abposr]-[A-Za-z0-9-]{10,}/,
  /(?<![A-Za-z0-9_-])AIza[A-Za-z0-9_-]{30,}/,
  /(?<![A-Za-z0-9_-])glpat-[A-Za-z0-9_-]{16,}/,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}/,
];

const PRIVATE_KEY = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/;

/** An address with a user and a password in it: `https://user:secret@host`. Starts only at the scheme. */
const URL_CREDENTIALS = /(?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]{0,20}:\/\/[^\s/@:]{1,200}:[^\s/@]{1,200}@/i;

/** Addresses, removed before the token check (an address's ids are not keys); `keysIn` reads them for `?key=...` first. */
const ADDRESS = /(?<![A-Za-z0-9+.-])(?:[a-z][a-z0-9+.-]{0,20}:\/\/|www\.)\S*/gi;

/**
 * A password given with its name: "password: x", "mot de passe = x", "my password is x", "le mdp est x" (also German,
 * Spanish, Italian, Dutch). The value counts only when it has 6 or more characters and holds a digit or a symbol, so
 * "the password is forgotten" or "le mot de passe est oublié" pass.
 */
const PASSWORD =
  /(?<![\p{L}\p{N}])(?:password|passwd|passcode|pwd|mot de passe|mdp|passwort|kennwort|contraseña|contrasena|parola d'ordine|wachtwoord)(?:\s+(?:is|est|ist|es|è|=|:)|\s*[:=])\s*["'“«]?([^\s"'”»]{6,200})/iu;

/** Runs of key characters (letters, digits, `_`, `-`), each looked at from its start only. */
const RUN = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{20,}/g;

/** How often a part switches between letters and digits (`a1b2` switches 3 times). */
function switches(part: string): number {
  let count = 0;
  let previous: "letter" | "digit" | undefined;
  for (const char of part) {
    const kind = char >= "0" && char <= "9" ? "digit" : "letter";
    if (previous !== undefined && kind !== previous) count++;
    previous = kind;
  }
  return count;
}

/**
 * A run of 20 or more key characters where one part between `-` and `_` has 16 or more letters and digits, holding at
 * least 2 digits and 2 letters, and switching between letters and digits at least 4 times: random keys and tokens do;
 * words, numbers, dates, product codes ("XPS13-9310"), slugs ("movie-watchlist-2024-v2") and words with a year
 * ("anticonstitutionnellement2025") do not.
 */
function looksLikeToken(run: string): boolean {
  return run.split(/[-_]/).some((part) => {
    if (part.length < 16) return false;
    const digits = part.replace(/[^0-9]/g, "").length;
    const letters = part.length - digits;
    return digits >= 2 && letters >= 2 && switches(part) >= 4;
  });
}

/**
 * Format characters (`\p{Cf}`: zero-width space, soft hyphen, bidi controls, the BOM), every other default-ignorable
 * code point (combining grapheme joiner, variation selectors, Hangul fillers, invisible Khmer vowels), lone
 * surrogates and control characters other than tab and line breaks: invisible, so a key with one inside still reads
 * as the key. Removed before any pattern runs (detection only; nothing is stored after a refusal).
 */
const INVISIBLE = /[\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]|[^\P{Cc}\t\n\r]/gu;

/**
 * Why `text` seems to hold a key, a password or a token, or undefined when it does not. The value is never returned.
 * Invisible characters are removed first, so a zero-width space or a soft hyphen inside a key does not hide it.
 */
export function secretValueIn(raw: string): SecretKind | undefined {
  const text = raw.replace(INVISIBLE, "");
  if (PRIVATE_KEY.test(text)) return "private-key";
  if (URL_CREDENTIALS.test(text)) return "url-credentials";
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (keysIn(line).length > 0) return "code-key";
  }
  if (KNOWN_PREFIXES.some((pattern) => pattern.test(text))) return "known-prefix";
  // A sentence's last mark is not part of the value ("le mot de passe est oublié." passes).
  const password = PASSWORD.exec(text)?.[1]?.replace(/[.,;:!?)\]]+$/u, "");
  if (password !== undefined && password.length >= 6 && /[^\p{L}]/u.test(password)) return "password";
  const withoutAddresses = text.replace(ADDRESS, " ");
  for (const match of withoutAddresses.matchAll(RUN)) {
    if (looksLikeToken(match[0])) return "token";
  }
  return undefined;
}
