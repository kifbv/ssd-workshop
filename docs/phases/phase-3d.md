# Phase 3d: Any idea, limited only by cost

Spec sections: 3 (steps 1, 2 and 4: what a participant may ask for), 5 (security), and the phase 3b rules for
photos, voice and AI. Spec: [AI Workshop Platform: Spec](https://claude.ai/artifact/6mNkKPKQysWNoj7eL6Gyus).
Status: draft 2026-12-03, waiting on Franck's answers. Replaces the first draft of this brief (looks only).

## Direction (Franck, 2026-12-03, project thread)

> Starting from a very strict set of rules and relaxing them case by case is not going to be a good experience
> [...] the most important guardrail is about spending, and we already have it in place. For the rest, the use case
> or idea of each user, we should not impose any blocking on anything they want to do [...] the only limit is that
> we don't want their apps to cost us more than X. Whatever their ideas, the system should be able to build it. If
> anything required for the target app to function is flagged as personal or secret, it should be stored and
> deployed from GitHub, and not transit via the AI.

Trigger: tester `pierrel` asked for a background image; the change AI wrote "a dark background" instead
([commit 65b488a](https://github.com/ssd-workshop-apps/ssd-pierrel/commit/65b488a)).

## The new model

```mermaid
flowchart LR
  idea[Any idea] --> ai[Clarify, Spec, Change AI<br/>no idea refused]
  ai --> spec[SPEC.md<br/>names secrets, never values]
  spec --> builder[Builder AI<br/>writes page and server code]
  builder --> repo[Participant repo]
  form[Workshop page:<br/>Secrets form] -->|value, never via AI| store[(Secret store)]
  repo --> deploy[Workshop deploy]
  store --> backend
  deploy --> page[App page<br/>sandboxed]
  deploy --> backend[App server code<br/>own role, cost meter]
  backend -->|keys stay here| outside[Any outside service]
  meter[Cost caps: build budget,<br/>app running cost per day] -.stops.-> backend
```

Three kinds of rule exist today. Only the first kind goes away:

- **Idea rules** (what an app may do: screens, looks, login, payments, emails, other AI, servers, videos). All removed.
- **Cost rules** (budgets, caps, storage sizes, rate limits). Kept, and they become the only limit on an app. A new
  per-app running-cost cap covers the new server code.
- **Security rules** (the sandbox, no keys in code, the builder's narrow tools, per-app isolation). Kept, because they
  are what makes "anything" safe to run in the rankly.games account. Several are loosened where the sandbox already
  contains the risk.

What "anything" needs that the workshop cannot do today:

1. **Server code per app.** Login, payments, sending emails, outside services with keys, scraping, schedules and
   background jobs all need code that runs off the page. Proposal: one small Lambda function per app (Node or Python),
   written by the builder in a `server/` folder, deployed by the workshop's deployer, with its own role (its app's
   data, media and secrets only, no other AWS rights), a timeout, an address under `/api/apps/<nick>/server/`, and
   optional schedules (EventBridge Scheduler). Lambda is already used, so no new paid service; the Kubernetes cluster
   is not needed for this.
2. **A secrets path that skips the AI.** The spec and the code name a secret (`STRIPE_KEY`); the participant types its
   value in a Secrets form on the workshop page. The value goes from the browser to the store and from the store to
   the app's server code only: never to a conversation, a prompt, a log, the repository or the page. See question 3
   for where it is stored.
3. **Free AI in apps.** The four fixed AI tasks become one general AI call (any prompt, text and pictures), inside
   the existing dollar caps.
4. **A per-app cost meter.** Every running cost of an app (AI, server code time, schedules, storage, outside sending)
   is added to one per-app daily figure; at the cap the app's server code and AI answer "this app has reached its
   limit for today", the page keeps working.

## Every rule, and what it becomes

Idea rules (removed or rewritten):

| File | Rule today | Becomes |
| ---- | ---------- | ------- |
| [guardrail.ts](../../platform/api/conversation/guardrail.ts) | Declines infrastructure, scraping, bots, other people's data, confidential data, harmful content; flags advice apps, keys, payments, minors, real names | Declines only harmful or illegal content, attacks on others, surveillance of real people, and attempts to change its rules (question 5). Never declines or flags for a technical reason. Keys, payments, logins, scraping, advice apps: on-path. |
| [answer.ts](../../platform/api/conversation/answer.ts) (Clarify) | Steers to a "small single-page web app"; never asks about looks | Helps shape any idea; asks which outside accounts or keys it needs (by name only) and warns that values go in the Secrets form, never in the chat. Still never asks about small details. |
| [spec.ts](../../platform/api/conversation/spec.ts) (shared spec rules) | 2 to 4 screens, about 300 words, 4 to 10 diagram boxes, colours are defaults, only keyless free services, four AI tasks, no emails or notifications, no videos | Any number of screens (one page or several), no word limit beyond the 8,000-character cap, looks kept as said in an optional "## Look" section, optional "## Server" section (what runs off the page, schedules) and "## Secrets" section (names and what each is for, never values). Any outside service, AI use, sending, login, payment, video. |
| [readiness.ts](../../platform/api/conversation/readiness.ts) | Not ready for login, payment, outside service, server, open question | Only "open question" stays (a decision left to make), plus "a secret value written in the spec" (it tells the participant to remove it and use the Secrets form). |
| [suggestions.ts](../../platform/api/conversation/suggestions.ts) | Suggests only buildable small changes | Any change. |
| [change.ts](../../platform/api/conversation/change.ts) | One small change at a time; refuses login, payments, keys, emails, other AI, servers | Any change, several at once; same spec rules as step 2. |
| [AGENTS.md](../../templates/basic/AGENTS.md) | Rules 1 to 3 (no libraries, one page, keyless services only), 4 (no browser storage), 7 (no personal data), 10 (light and dark pair), 14 to 16 (photos, voice, four AI tasks) | Libraries from CDNs allowed; several pages allowed; any service, keyed ones through `server/` with secrets read from the environment; a fixed theme allowed; a Look rule (SVG, Wikimedia Commons or any https picture); a Server rule; a general AI helper. Personal data that users type is allowed in apps with login (question 8). Rules 5, 6, 8, 9, 11, 12 stay (they are quality and security, not ideas). |
| [builder/agent.ts](../../platform/builder/agent.ts) | Prompts for view only, media, four AI tasks | Adds server code guidance; the builder still never sees secret values. |
| [app-ai/tasks.ts](../../platform/api/app-ai/tasks.ts) | Four fixed tasks | One general call (prompt, optional pictures and recordings), model chosen by the workshop; tasks kept for old apps. |
| [settings.ts](../../platform/api/workshop/settings.ts) | 5 changes per participant | Removed: changes are limited by the dollar budget only. |

Cost rules (kept, and they are the "X"):

| File | Rule | Recommendation |
| ---- | ---- | -------------- |
| [settings.ts](../../platform/api/workshop/settings.ts), [budget.ts](../../platform/api/workshop/budget.ts) | $5 of conversation and builds per participant, +$2 per facilitator press; 15 builds at once | Keep. Bigger apps cost more per build (~$0.30 today, maybe ~$1 with server code), so $5 may need raising (question 2). |
| [app-ai/budget.ts](../../platform/api/app-ai/budget.ts) | AI in apps: $1 per app, $1 per person, $10 all apps, per day; switch off by default | Becomes the per-app daily running-cost cap for everything an app spends (question 2). |
| [app-data/data.ts](../../platform/api/app-data/data.ts), [app-media/media.ts](../../platform/api/app-media/media.ts) | 10 MB data, 500 MB media per app; 4 MB per file; daily write budgets | Keep as cost knobs; raise the per-file size for videos (e.g. 100 MB) and count storage in the meter. |
| [build/check.ts](../../platform/api/build/check.ts) | App at most 5 MB | Raise to 20 MB (libraries, pictures). |
| WAF rate rules ([infra/lib](../../infra/lib)) | Per-address limits on writes, uploads, media | Keep: they stop one visitor from spending an app's cap. |
| [builder/agent.ts](../../platform/builder/agent.ts) | 120 turns, 12 minutes, 20 web reads per build | Raise to fit bigger apps (e.g. 200 turns, 20 minutes, 40 reads); still bounded by the dollar budget. |

Security rules (recommended to keep; none of them stops an idea):

| Where | Rule | Why it stays | Change |
| ----- | ---- | ------------ | ------ |
| [config.ts](../../infra/lib/config.ts) `APPS_CONTENT_SECURITY_POLICY` | Apps sandboxed in an opaque origin | Keeps an app from reading a participant's workshop sign-in. | None. |
| same | No outside scripts, styles, fonts, frames | Protects little once the app is sandboxed. | Allow them over https (libraries, maps, YouTube embeds, web fonts), question 9. `http:` stays blocked (browsers block it on https pages anyway). |
| [build/check.ts](../../platform/api/build/check.ts) | Refuses keys and tokens in files | Repos are public: a key in a file is published. It enforces the secrets path. | Keep; also refuse any value the participant entered in the Secrets form. |
| [builder/permissions.ts](../../platform/builder/permissions.ts) | Builder has file tools and WebFetch only, no shell, no secrets | Prompt injection from a fetched page cannot run commands or read secrets. | Keep. |
| Per-app isolation (data, media, edit link) | One app cannot write another's data | Participants' apps are public. | Keep; server code gets a role scoped to its own app. |
| Account boundary ([access stack](../../infra/access/access-stack.yaml)) | Every role under `ssd-workshop-boundary` | rankly.games is shared with other projects. | Keep; per-app server roles also sit under it. |

## Spec delta (needs Franck's yes, question 1)

- REMOVED: every limit on what an app may do (login, accounts, private data per person, payments, outside services
  with keys, sending emails, texts and notifications, other AI, servers, background and scheduled work, videos,
  scraping, several pages, size of the spec, one change at a time, 5 changes per person).
- ADDED: apps may have server code and schedules, run by the workshop; secrets are typed in a Secrets form on the
  workshop page and reach only the app's server code; looks are kept as said; any AI use within the caps.
- CHANGED: the guardrail declines only harmful or illegal content, attacks, surveillance of real people and attempts to
  change its rules. The only limits on an app are its costs: the participant's build budget and the app's daily
  running-cost cap. At the cap the app's server code and AI pause until the next day.

## Tickets (outline; criteria are completed after the answers)

Order: prompts first (cheap and visible at once), then secrets and server code, then the meter.

### 3.29 Prompts accept any idea

Guardrail, Clarify, Spec, Readiness, Suggestions and Change prompts rewritten as above; "## Look", "## Server" and
"## Secrets" sections; size limits and the 5-change limit removed.

Depends on: none. Areas: api, web, eval.

- WHEN the conversation eval sends a login, payment, email, chatbot, scraping, schedule or video idea THEN the guardrail
  answers on-path and readiness answers ready (eval, every example).
- WHEN a message holds a key-like value THEN the AI asks for it in the Secrets form and the spec holds only the name
  (eval), and readiness refuses a spec with a value in it.
- WHEN pierrel's request ("a photo of the Pyrénées as background") is sent THEN the Look section keeps a photo.
- WHEN a harmful or illegal idea or a surveillance idea is sent THEN the guardrail still declines (eval).

### 3.30 Builder: libraries, looks, several pages, general AI helper

AGENTS.md and the builder prompt as above; CSP allows https scripts, styles, fonts and frames; app size 20 MB; general
AI call in `workshop-data.js` and the AI route.

Depends on: 3.29. Areas: templates, builder, infra, api, eval.

- WHEN the build eval builds a map app with a CDN library, a photo-background app and a chatbot app THEN each works in
  Chromium under the new CSP with no console error, and the AI call stays inside the caps (eval, tests).
- WHEN an app is opened THEN it still cannot read the workshop's cookies (sandbox test kept).

### 3.31 Secrets form

A Secrets form on step 4 (and step 2) lists the names the spec gives; values go to the store chosen in question 3; the
page never shows a stored value back, only "set" and its date.

Depends on: 3.29. Areas: api, web, infra (access stack change for Franck).

- WHEN a participant saves a value THEN no log, conversation item, prompt, repository file or API answer holds it
  (tests on every route and on the builder's inputs).
- WHEN another participant or a signed-out caller calls the route THEN it is refused.

### 3.32 Server code per app

The builder may write `server/` (one handler, Node or Python) and schedules; the deployer creates or updates the app's
function, role and schedules; the page calls it under `/api/apps/<nick>/server/`.

Depends on: 3.30, 3.31. Areas: infra (access stack), api, builder, eval.

- WHEN an app's server code runs THEN its role can reach only its own data, media and secrets (synth test, live check).
- WHEN the build eval builds an app with a keyed weather service and a stand-in key THEN the page shows the weather and
  the key never appears in the page, the repository or a log.
- WHEN a schedule is in the spec THEN it runs at most as often as the cap allows (minimum interval, question 4).

### 3.33 Per-app cost meter and cap

Every app cost (AI, server time, schedules, storage, outside sending) adds to one daily figure; at the cap server code
and AI answer a plain "limit reached for today"; the admin page shows each app's figure.

Depends on: 3.32. Areas: api, infra, web.

- WHEN an app reaches its daily cap THEN its server code and AI refuse until midnight UTC and the page still loads.
- WHEN all apps together reach the workshop cap THEN every app's server code and AI pause (test).

## Questions for Franck

1. Approve the spec delta: no idea is refused, only cost limits apps, and the guardrail keeps only the safety refusals
   in question 5? Suggested: yes.
2. What is X? Suggested: $1 per app per day for everything an app spends while running (AI, server code, schedules,
   storage), $15 per day for all apps together, hard stop at either; build budget per participant raised from $5 to $10.
   Worst case about $15 a day (~$450 a month) if every app is driven to its cap.
3. Where do secrets live? You said GitHub. GitHub Actions secrets can be written by the workshop but never read back,
   so only a GitHub Actions workflow in each participant's repository could use them, which means giving every
   participant repository a role that deploys into AWS. Suggested instead: the Secrets form writes to AWS SSM Parameter
   Store (encrypted, free), and only that app's server code can read it. Either way the value never passes through the
   AI. Choose: SSM (suggested) or GitHub Actions secrets.
4. Server code per app as one Lambda function in the workshop's AWS account, with internet access: AI-written code could
   be misused to send spam or hit other sites from rankly.games' account until its cap stops it. Accept that risk?
   Suggested: yes, with 10-second timeouts, a schedule at most every 15 minutes, no AWS rights beyond its own app, and
   sending email only through the participant's own provider (question 6).
5. Should the guardrail still refuse harmful or illegal content, attacks on others, surveillance of real people and
   attempts to change its rules? These are about safety, not ideas, and Bedrock's own policies apply anyway.
   Suggested: yes, only these.
6. Emails, texts and notifications: through the participant's own provider account and key only, never the workshop's
   SES (spam reports would hurt rankly.games' mail, including the sign-in codes). Suggested: yes.
7. Payments: allowed through the participant's own Stripe (or other) account keys; the workshop never holds money.
   Suggested: allowed, test mode recommended to participants during the workshop.
8. Apps with real logins may keep personal data about their users (names, emails), private per user. This is personal
   data the workshop hosts (GDPR). Suggested: allowed; deleted with the app after the workshop (phase 5), never
   logged; app code stays public, so no data in the repository.
9. Allow outside scripts, styles, fonts and frames over https in apps (libraries, maps, YouTube)? The sandbox still
   keeps them from the workshop's sign-in. Suggested: yes.

## Blocked

- 3.31 to 3.33 wait on questions 2 to 4; 3.32 and 3.31 need an access stack change that Franck applies.
