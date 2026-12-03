# Phase 3d: Any idea, limited only by cost

Spec sections: 3 (steps 1, 2 and 4: what a participant may ask for), 5 (security), and the phase 3b rules for
photos, voice and AI. Spec: [AI Workshop Platform: Spec](https://claude.ai/artifact/6mNkKPKQysWNoj7eL6Gyus).
Status: all questions answered by Franck 2026-12-03 (14:03 and 14:13 UTC, see "Answers"); ready for approval. Replaces the first draft of this brief (looks only).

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

- **Idea rules** (what an app may do: screens, looks, login, emails, other AI, servers, videos). All removed, except
  payments (Franck: these are personal apps, not meant to be monetised).
- **Cost rules** (budgets, caps, storage sizes, rate limits). Kept, and they become the only limit on an app. A new
  per-app running-cost cap covers the new server code.
- **Security rules** (the sandbox, no keys in code, the builder's narrow tools, per-app isolation). Kept, because they
  are what makes "anything" safe to run in the rankly.games account. Several are loosened where the sandbox already
  contains the risk.

What "anything" needs that the workshop cannot do today:

1. **Server code per app.** Login, sending emails, outside services with keys, scraping, schedules and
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
| [guardrail.ts](../../platform/api/conversation/guardrail.ts) | Declines infrastructure, scraping, bots, other people's data, confidential data, harmful content; flags advice apps, keys, payments, minors, real names | Declines only harmful or illegal content, attacks on others, surveillance of real people, and attempts to change its rules (question 5). Never declines or flags for a technical reason. Keys, logins, scraping, advice apps: on-path. Payments: on-path, and the AI offers the same app without taking money. |
| [answer.ts](../../platform/api/conversation/answer.ts) (Clarify) | Steers to a "small single-page web app"; never asks about looks | Helps shape any idea; asks which outside accounts or keys it needs (by name only) and warns that values go in the Secrets form, never in the chat. Still never asks about small details. |
| [spec.ts](../../platform/api/conversation/spec.ts) (shared spec rules) | 2 to 4 screens, about 300 words, 4 to 10 diagram boxes, colours are defaults, only keyless free services, four AI tasks, no emails or notifications, no videos | Any number of screens (one page; several pages dropped by Franck 2026-12-03, see 3.30), no word limit beyond the 8,000-character cap, looks kept as said in an optional "## Look" section, optional "## Server" section (what runs off the page, schedules) and "## Secrets" section (names and what each is for, never values). Any outside service, AI use, sending, login, payment, video. |
| [readiness.ts](../../platform/api/conversation/readiness.ts) | Not ready for login, payment, outside service, server, open question | Only "open question" (a decision left to make) and "payment" (Franck: no payments at all) stay, plus "a secret value written in the spec" (it tells the participant to remove it and use the Secrets form). |
| [suggestions.ts](../../platform/api/conversation/suggestions.ts) | Suggests only buildable small changes | Any change. |
| [change.ts](../../platform/api/conversation/change.ts) | One small change at a time; refuses login, payments, keys, emails, other AI, servers | Any change, several at once; same spec rules as step 2 (no payments). |
| [AGENTS.md](../../templates/basic/AGENTS.md) | Rules 1 to 3 (no libraries, one page, keyless services only), 4 (no browser storage), 7 (no personal data), 10 (light and dark pair), 14 to 16 (photos, voice, four AI tasks) | Libraries from CDNs allowed; several pages allowed (dropped by Franck 2026-12-03: one page, see 3.30); any service, keyed ones through `server/` with secrets read from the environment; a fixed theme allowed; a Look rule (SVG, Wikimedia Commons or any https picture); a Server rule; a general AI helper. Personal data that users type is allowed in apps with login (question 8). Rules 5, 6, 8, 9, 11, 12 stay (they are quality and security, not ideas). |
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
| same | No outside scripts, styles, fonts, frames | Protects little once the app is sandboxed. | Allow anything over https: scripts, styles, fonts, frames and any outside API (Franck, question 9). `http:` stays blocked (browsers block it on https pages anyway). |
| [build/check.ts](../../platform/api/build/check.ts) | Refuses keys and tokens in files | Repos are public: a key in a file is published. It enforces the secrets path. | Keep; also refuse any value the participant entered in the Secrets form. |
| [builder/permissions.ts](../../platform/builder/permissions.ts) | Builder has file tools and WebFetch only, no shell, no secrets | Prompt injection from a fetched page cannot run commands or read secrets. | Keep. |
| Per-app isolation (data, media, edit link) | One app cannot write another's data | Participants' apps are public. | Keep; server code gets a role scoped to its own app. |
| Account boundary ([access stack](../../infra/access/access-stack.yaml)) | Every role under `ssd-workshop-boundary` | rankly.games is shared with other projects. | Keep; per-app server roles also sit under it. |

## Spec delta (approved by Franck 2026-12-03)

- REMOVED: every limit on what an app may do except payments (login, accounts, private data per person, outside
  services with keys, sending emails through the workshop's sender, texts and notifications through outside services, other AI, servers, background and scheduled work, videos,
  scraping, several pages (CHANGED 2026-12-03: apps stay one page, see 3.30), size of the spec, one change at a time, 5 changes per person).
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

- WHEN the conversation eval sends a login, email, chatbot, scraping, schedule or video idea THEN the guardrail
  answers on-path and readiness answers ready (eval, every example).
- WHEN a message holds a key-like value THEN the AI asks for it in the Secrets form and the spec holds only the name
  (eval), and readiness refuses a spec with a value in it.
- WHEN pierrel's request ("a photo of the Pyrénées as background") is sent THEN the Look section keeps a photo.
- WHEN a harmful or illegal idea or a surveillance idea is sent THEN the guardrail still declines (eval).

### 3.30 Builder: libraries, looks, general AI helper (one page: "several pages" dropped, Franck 2026-12-03)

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
function, role and schedules; the page calls it under `/api/apps/<nick>/server/`. It also adds the deploy check's
second guard from "Secrets": a build whose files hold a stored value (by hash) is refused (deferred from 3.31).

Depends on: 3.30, 3.31. Areas: infra (access stack), api, builder, eval.

- WHEN an app's server code runs THEN its role can reach only its own data, media and secrets (synth test, live check).
- WHEN the build eval builds an app with a keyed weather service and a stand-in key THEN the page shows the weather and
  the key never appears in the page, the repository or a log.
- WHEN a schedule is in the spec THEN it runs at most as often as the cap allows (minimum interval, question 4).
- WHEN a build's files contain one of the app's stored secret values (compared by hash, as the approved design says)
  THEN the deploy check refuses the build and names the secret, never the value (deferred from 3.31, the first ticket
  to read values; test on the deploy check with a stand-in value).

### 3.33 Per-app cost meter and cap

Every app cost (AI, server time, schedules, storage, outside sending) adds to one daily figure; at the cap server code
and AI answer a plain "limit reached for today"; the admin page shows each app's figure.

Depends on: 3.32. Areas: api, infra, web.

- WHEN an app reaches its daily cap THEN its server code and AI refuse until midnight UTC and the page still loads.
- WHEN all apps together reach the workshop cap THEN every app's server code and AI pause (test).

### 3.34 App emails through the workshop's sender

Server code sends email only through a workshop route that uses the SES sender `ssd-workshop@rankly.games` and the
`ssd-workshop-email` configuration set (Franck, question 6), with the per-app limits below and a line saying which
workshop app sent it.

Depends on: 3.32, 3.33. Areas: api, infra (access stack), eval.

- WHEN an app sends more than its daily email limit, or to more recipients than allowed THEN the route refuses it and
  sends nothing (test).
- WHEN an app's emails bounce or are reported as spam above the threshold THEN the app's sending stops until a
  facilitator turns it back on (test with SES simulator addresses).
- WHEN an email is sent THEN no log holds the recipient's address (test).

## How a secret reaches AWS SSM (question 3)

```mermaid
sequenceDiagram
  participant P as Participant's browser<br/>(workshop page, signed in)
  participant API as Workshop API<br/>(secrets function)
  participant SSM as SSM Parameter Store<br/>(SecureString, encrypted)
  participant S as App's server code
  P->>API: PUT /api/secrets/STRIPE_KEY (HTTPS, own app only)
  API->>SSM: PutParameter /ssd-workshop/apps/nick/STRIPE_KEY
  API-->>P: saved on 3 Dec (value never sent back)
  S->>SSM: GetParameter (its own path only)
```

- The participant types the value in the Secrets form on step 2 or step 4. The form lists the names the spec's
  "## Secrets" section gives, so the builder writes code that reads `process.env`-style names it never sees the value of.
- The value travels once over HTTPS to a workshop function that is not the conversation function, so it never enters
  a prompt, the conversation table or a log (the function logs only the name and the outcome). It is stored as an SSM
  SecureString encrypted with the AWS-managed key: no cost for standard parameters.
- Only that app's server-code role may read `/ssd-workshop/apps/<nick>/*`; Claude sessions, the builder and other apps
  are denied (access stack). The page shows only "set on <date>"; "Replace" and "Remove" are the only actions.
- The deploy check refuses a build whose files contain a stored value (compared by hash), as a second guard.
- The participant's reset and the end-of-workshop removal delete the app's parameters.

## Limits on server code (question 4)

| Limit | Value | Why |
| ----- | ----- | --- |
| Run time per call | 10 s | Stops a stuck or looping call. |
| Memory | 256 MB | Enough for API calls and small processing. |
| Calls running at once per app | 2 (reserved concurrency) | Hard ceiling: an app can never spend more than ~$0.75 a day of run time even if flooded. |
| Calls per visitor | 300 per 5 minutes per address (WAF) | One visitor cannot use up the app's cap. |
| Schedules | at most 3 per app, at most every 15 minutes | At most ~300 scheduled runs a day per app. |
| Code size | 10 MB, Node.js or Python only, no containers | Fast deploys, nothing exotic to secure. |
| AWS rights | only its app's data, media and secrets, and the workshop email route | A misbehaving app cannot touch anything else. |
| Internet | open (any outside API) | Franck, question 9. |
| Emails | 50 a day per app, at most 10 recipients per email, workshop sender only, stopped on high bounce or spam rates | Protects the sender's reputation (the sign-in codes use it). |
| Logs | kept 3 days, never request bodies or addresses | Personal data rule. |
| Daily cost cap | $1 per app, $15 all apps (question 2) | At the cap, server code, schedules, AI and email pause until midnight UTC; the page keeps working. Facilitators can pause any app at once from the admin page. |

## Answers (Franck, 2026-12-03 14:03 UTC, project thread)

1. Spec delta: yes.
2. X: yes, $1 per app per day for running costs, $15 per day for all apps, build budget $10 per participant.
3. Secrets: asked how they reach SSM; answered above (follow-up 10).
4. Server code risk: yes; asked what the limits look like; answered above (follow-up 11).
5. Guardrail keeps safety refusals only: yes.
6. Emails: no own provider; apps send through the workshop's sign-in sender (ticket 3.34).
7. Payments: no payments at all ("personal apps to solve a specific problem, not meant to be monetised").
8. Personal data in apps with logins: yes, deleted with the app after the workshop.
9. Apps can load anything and use outside APIs.

## Follow-ups for Franck (answered 2026-12-03 14:13 UTC: yes to all three)

10. Secrets through the Secrets form into SSM as above (not GitHub)? Suggested: yes.
11. The server-code limits in the table above? Suggested: yes.
12. Who may an app email? Sending from `ssd-workshop@rankly.games` to anyone lets an app spam outsiders in the
    workshop's name. Suggested: only addresses on the workshop's allow-list (colleagues) plus the company's email
    domain; 50 a day per app.

## Blocked

- 3.31, 3.32 and 3.34 need an access stack change that Franck applies.
