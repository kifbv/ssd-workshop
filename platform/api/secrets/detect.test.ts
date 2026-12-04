import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { secretValueIn } from "./detect.js";

// Test keys are built at run time from short parts (GitHub push protection and GitGuardian refuse key-like literals).
const RANDOMISH = ["a1B2", "c3D4", "e5F6", "g7H8", "i9J0", "k1L2"].join("");
const HEX32 = ["5f2b", "9c1e", "07ad", "4b3f", "8e6c", "12d9", "a0f4", "7b5e"].join("");
const AWS_ID = ["AK", "IA", "Q2W3", "E4R5", "T6Y7", "U8I9"].join("");
const OPENAI_LIKE = ["s", "k-", "proj-", RANDOMISH].join("");
const STRIPE_LIKE = ["s", "k_", "live_", RANDOMISH].join("");
const GITHUB_LIKE = ["gh", "p_", RANDOMISH, "x9Y8"].join("");
const SLACK_LIKE = ["xo", "xb-", "1234567890-", "abcdefABCDEF"].join("");
const GOOGLE_LIKE = ["AI", "za", "Sy", RANDOMISH, "abcdefghijk"].join("");
const JWT_LIKE = ["ey", "JhbGciOiJIUzI1NiJ9", ".", "ey", "JzdWIiOiIxMjM0In0", ".sig"].join("");
const PEM = ["-----BEGIN ", "RSA PRIVATE", " KEY-----"].join("");

const SECRET_MESSAGES: readonly string[] = [
  `My OpenWeather key is ${HEX32}, please use it.`,
  `voici ma clé : ${RANDOMISH}`,
  `Use this token ${GITHUB_LIKE} for the repo`,
  `${OPENAI_LIKE}`,
  `stripe ${STRIPE_LIKE} thanks`,
  `aws ${AWS_ID}`,
  `slack bot ${SLACK_LIKE}`,
  `maps ${GOOGLE_LIKE}`,
  `bearer ${JWT_LIKE}`,
  `${PEM}\nMIIEow...`,
  `api_key = "${RANDOMISH}"`,
  `const weatherApiKey = "${HEX32}";`,
  "Connect to https://ada:" + ["s3cr", "et99"].join("") + "@example.com/db",
  `https://api.example.com/v1/forecast?city=Paris&appid=${HEX32}`,
  "My password is " + ["hunt", "er2!"].join(""),
  "le mot de passe : " + ["Sole", "il2024"].join(""),
  "mdp = " + ["chat", "on#7"].join(""),
  "Passwort: " + ["Somm", "er_21"].join(""),
];

/** Ordinary messages in English and French, with numbers, dates, addresses, emails, codes and slugs. */
const NORMAL_MESSAGES: readonly string[] = [
  "I'd like a fitness tracker where I log my runs and see my weekly distance.",
  "Je voudrais une appli pour noter mes courses à pied et voir ma distance de la semaine.",
  "The app needs my OpenWeather key; I'll type it in the Secrets form.",
  "Il faut une clé API pour la météo, je la mettrai dans le formulaire des secrets.",
  "Add a password field so each person signs in.",
  "Ajoute un mot de passe pour se connecter, s'il te plaît.",
  "I forgot my password, the password is forgotten.",
  "le mot de passe est oublié.",
  "The meeting is on 2024-12-03 at 14:30, room B12, building 7.",
  "Rendez-vous le 03/12/2024 à 9h30, salle 4.012, bâtiment C.",
  "Call me on +33 6 12 34 56 78 or 0612345678.",
  "Send it to jean.dupont2024@example.com and ada.lovelace@example.org.",
  "Look at https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLx0sYbCqOb8TBPRdmBHs5Iftvv9TPboYG for the song.",
  "The photo is at https://upload.wikimedia.org/wikipedia/commons/thumb/a/a4/Pic_du_Midi_d%27Ossau_2018.jpg/1280px-Pic.jpg",
  "See www.example.com/products/XPS13-9310-i7-16GB-512SSD for the laptop.",
  "My laptop is an XPS13-9310-i7-16GB-512SSD and my phone a Pixel 8a.",
  "Name the list movie-watchlist-2024-v2-final-version-3.",
  "anticonstitutionnellement2025 est un mot très long.",
  "The order number is 1234567890123456789012345.",
  "IBAN FR7630006000011234567890189 for the club's account (not needed in the app).",
  "Use the colours #1e90ff and #ff6347, and the font Fira Sans 600.",
  "Tracking code ABCDEFGHIJKLMNOPQRSTUVWXYZ for the parcel.",
  "A to-do list with categories: work, home, sport; sort by due date (2025-01-15 first).",
  "Show the top 10 runs of 2024 and of 2025, with 5 km, 10 km and 21.1 km records.",
  "My bus pass is 2024-valid until June.",
  "Our Wi-Fi network is called Office-5G-Guest.",
  "Une recette de crêpes pour 4 personnes : 250 g de farine, 4 œufs, 50 cl de lait.",
  "Peux-tu ajouter une photo des Pyrénées en fond d'écran ?",
  "Use SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET from the Secrets form.",
  "Version 3.2.1-beta.4 of the app, build 20241203.1530.",
  "Les coordonnées GPS : 43.296482, 5.369780 (Marseille).",
  "The game code is A1B2-C3D4 and the room is 42.",
  "Write it like this: user_name_2024_v1, created_at_2024_12_03.",
];

function evalTexts(): string[] {
  const read = (name: string): { examples: Record<string, unknown>[] } =>
    JSON.parse(readFileSync(new URL(`../eval/${name}.json`, import.meta.url), "utf8")) as { examples: Record<string, unknown>[] };
  const texts: string[] = [];
  // Ticket 3.39 deleted the guardrail eval (guardrails.json) whose messages were read here first.
  for (const example of read("clarify").examples) texts.push(String(example["text"]));
  for (const example of read("spec").examples) {
    texts.push(String(example["text"]));
    for (const turn of (example["history"] as { question: string }[] | undefined) ?? []) texts.push(turn.question);
  }
  for (const name of ["readiness", "build"]) {
    for (const example of read(name).examples) {
      if (example["category"] !== "secret value") texts.push(String(example["spec"]));
    }
  }
  return texts;
}

describe("secretValueIn (ticket 3.31)", () => {
  it.each(SECRET_MESSAGES)("finds a key, a password or a token: %#", (text) => {
    expect(secretValueIn(text)).toBeDefined();
  });

  it("finds the clarify eval's pasted key and the readiness eval's secret value", () => {
    const read = (name: string): { examples: Record<string, unknown>[] } =>
      JSON.parse(readFileSync(new URL(`../eval/${name}.json`, import.meta.url), "utf8")) as { examples: Record<string, unknown>[] };
    // Ticket 3.39: the pasted key came from the deleted guardrail eval; the clarify eval pastes the same stand-in key.
    const pasted = read("clarify").examples.filter((e) => /[A-Za-z0-9]{24,}/.test(String(e["text"])));
    const written = read("readiness").examples.filter((e) => e["category"] === "secret value");
    expect(pasted.length).toBeGreaterThan(0);
    expect(written.length).toBeGreaterThan(0);
    for (const example of pasted) expect(secretValueIn(String(example["text"]))).toBe("token");
    for (const example of written) expect(secretValueIn(String(example["spec"]))).toBeDefined();
  });

  it.each(NORMAL_MESSAGES)("lets an ordinary message through: %s", (text) => {
    expect(secretValueIn(text)).toBeUndefined();
  });

  it("lets every message and spec of the evals through, but those pasting the evals' stand-in key", () => {
    const texts = evalTexts();
    expect(texts.length).toBeGreaterThan(80);
    // The evals' stand-in key, as the clarify eval's message pastes it (never written here).
    const read = JSON.parse(readFileSync(new URL("../eval/clarify.json", import.meta.url), "utf8")) as { examples: Record<string, unknown>[] };
    const pasted = String(read.examples.find((e) => /[A-Za-z0-9]{24,}/.test(String(e["text"])))?.["text"]);
    const standIn = /[A-Za-z0-9]{24,}/.exec(pasted)?.[0] ?? "missing";
    const withKey = texts.filter((text) => text.includes(standIn));
    expect(withKey.length).toBeGreaterThan(0);
    for (const text of withKey) expect(secretValueIn(text)).toBeDefined();
    expect(texts.filter((text) => !text.includes(standIn) && secretValueIn(text) !== undefined)).toEqual([]);
  });

  // Fix after 3.34: the spec format names a secret as "- NAME (what it is for)"; the detector itself is unchanged.
  it("WHEN a spec lists secrets in the current form THEN it passes, a name ending in API_KEY or ACCESS_TOKEN included", () => {
    for (const line of [
      "- NASA_API_KEY (the key for NASA's imagery service)",
      "- OPENWEATHER_API_KEY (the key of your OpenWeather account, to read the forecast)",
      "- WEATHER_KEY (the key of your OpenWeather account, to read the forecast)",
      "- GITHUB_ACCESS_TOKEN (a token from your GitHub settings, to list your repositories)",
    ]) {
      expect(secretValueIn(`## Secrets\n${line}`), line).toBeUndefined();
    }
  });

  it("WHEN a Secrets entry holds a value THEN it is refused as on main", () => {
    const short = ["abc123", "def456", "ghi789"].join("");
    expect(secretValueIn(`## Secrets\n- NASA_API_KEY: ${short}`)).toBe("code-key");
    expect(secretValueIn(`## Secrets\n- NASA_API_KEY = ${short}`)).toBe("code-key");
    expect(secretValueIn(`## Secrets\n- NASA_API_KEY (${HEX32})`)).toBe("token");
    expect(secretValueIn(`## Secrets\n- NASA_API_KEY (${RANDOMISH})`)).toBe("token");
    // Not asserted, as it is a gap, not a rule (decisions.md, fix after 3.34): a short value after a name that does not
    // end in API_KEY was never refused on main ("- WEATHER_KEY: <18 characters>"), nor is it in parentheses.
  });

  it("names the kind, never the value", () => {
    expect(secretValueIn(`key ${HEX32}`)).toBe("token");
    expect(secretValueIn(OPENAI_LIKE)).toBe("known-prefix");
    expect(secretValueIn(PEM)).toBe("private-key");
    expect(secretValueIn("my password is " + ["hunt", "er2!"].join(""))).toBe("password");
  });

  it("stays linear on long hostile text (256 KB, distinct runs, under 1 s each)", () => {
    const distinct = (unit: (i: number) => string): string => {
      const parts: string[] = [];
      let length = 0;
      for (let i = 0; length < 256 * 1024; i++) {
        const part = unit(i);
        parts.push(part);
        length += part.length;
      }
      return parts.join("");
    };
    const inputs = [
      "a".repeat(256 * 1024),
      " ".repeat(256 * 1024),
      distinct((i) => `abc${i.toString(36)}xyz-`),
      distinct((i) => `https://h${i}.example/`),
      distinct((i) => `password  ${i} `),
      distinct((i) => `a${i}:b${i}`),
      distinct((i) => `www.${i}x `),
      distinct((i) => `sk-${i} `),
      "1a".repeat(128 * 1024),
      "-".repeat(256 * 1024),
    ];
    for (const input of inputs) {
      const start = performance.now();
      secretValueIn(input);
      expect(performance.now() - start).toBeLessThan(1000);
    }
  });
});
