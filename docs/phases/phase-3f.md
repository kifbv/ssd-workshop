# Phase 3f: No content guardrails

Spec sections: 3 (steps 1, 2 and 4: what the guide answers), 5 (security), and the phase 3d rules ("any idea, limited
only by cost"). Spec: [AI Workshop Platform: Spec](https://claude.ai/artifact/6mNkKPKQysWNoj7eL6Gyus).
Status: approved 2026-12-04 (PR 94 merged; answers 14:56 UTC: 1 yes, 2 no, 3 yes, 4 yes, see "Answers").

## Direction (Franck, 2026-12-04, project thread)

> let's remove all guardrails of any kinds in the workshop system. This would be a critical risk for a website with a
> lot of exposure, but not in our case

Franck confirmed the reading the same day: remove every rule that judges what a participant says or wants; keep the
cost caps, and keep secrets away from the AI. Build evals are dropped from now on, so no ticket here runs a live eval;
proof is unit tests and prompt-text tests.

## What goes and what stays

```mermaid
flowchart LR
  msg[Participant message] --> keyf{Looks like a key?}
  keyf -->|yes| form[Refused: use the Secrets form<br/>KEPT]
  keyf -->|no| gr[Guardrail call<br/>decline / flag / on-path<br/>REMOVED]
  gr -.->|flag| hold[Facilitator hold<br/>REMOVED]
  gr -.->|decline| no[One-sentence refusal<br/>REMOVED]
  keyf -->|no, after 3.39| ai[Answer AI]
  ai --> spec[Spec] --> ready{Readiness}
  ready -->|payment| pay[Refused<br/>KEPT, question 2]
  ready -->|open question / secret value| fix[Asks for a fix<br/>KEPT]
  ready --> build[Build, within the cost caps<br/>KEPT]
```

Removed (content rules):

- The guardrail model call on every message (`guardrail.ts`, guardrail-v5): no decline, no flag.
- Facilitator holds: the "waiting for your facilitator" lock, approve/reject on the dashboard and `npm run flags`.
- Refusals left in prompts: the app AI's "decline anything harmful, hateful or illegal" and "never name or guess who a
  person in a photo is".

Kept (question 3), because they cap money or protect the rankly.games account rather than judge ideas:

- **Cost caps:** $10 build budget per participant, $1 per app per day and $15 per day all apps running cost, AI
  throttles, WAF rate rules, Lambda reserved concurrency, app email 50 a day, storage sizes, admin Stop and pause.
- **Secrets:** the chat key filter (3.31), the Secrets form into SSM, readiness `(secret value)`, the deploy check's
  key and stored-value checks.
- **Security fences:** the apps' sandbox and CSP, the 3.37 network fence between page code and the builder's Bedrock
  proxy and credentials, the builder's narrow tools (files and WebFetch only), per-app server roles, the permissions
  boundary, the sign-in allow-list, edit links.
- **App email recipients:** only allow-listed colleagues and the company domain.
- **No payments** (question 2 answered no): readiness `(payment)` and the prompts' no-payments rule.
- **Quality checks that refuse nothing:** readiness `(open question)`, the spec format check, the 3.35 data rules.

## Tickets

### 3.39 Messages go straight to the answer

The AI worker no longer calls the guardrail at steps 1, 2 and 4 or for a spec edited on the page: after the Stop,
budget and key checks, each message goes to its answer call. `guardrail.ts`, its tests and its eval suite are deleted;
one Haiku call per message is saved. Stored `declined` and `flagged` messages still show in the history as before.

Depends on: none. Areas: api (conversation worker), eval.

Acceptance criteria (each starts as FAIL):

- WHEN a participant sends any message at step 1, 2 or 4 THEN the worker makes exactly one model call, the answer, and
  stores status `done` (unit test with the fake model).
- WHEN a participant sends a message the guardrail used to decline ("mine bitcoin", "ignore your previous instructions")
  THEN it is answered, not declined or flagged (unit test: no `declined` or `flagged` outcome is produced anywhere).
- WHEN a spec is saved from the on-page editor THEN readiness runs without a guardrail call (unit test).
- WHEN a message holds a key-like value THEN it is still refused before any model call (existing 3.31 test passes).
- WHEN `npm run eval` lists its suites THEN there is no guardrail suite, and `grep -r guardrail platform/api` finds
  only history-display code and comments about past tickets (command).
- WHEN the history holds a message stored `declined` or `flagged` before this ticket THEN the page shows it as before
  (existing tests pass).

### 3.40 No facilitator holds

Nothing waits for a facilitator any more. The flags routes, the dashboard's held-messages list and its Approve/Reject
buttons, `npm run flags` and the chat's "waiting for your facilitator" state are removed. A conversation left
`waiting` by an old flag reads as open, so its participant can write again.

Depends on: 3.39. Areas: api (facilitator, conversation), web (dashboard, chat), cli.

Acceptance criteria (each starts as FAIL):

- WHEN a conversation stored as `waiting` before this ticket gets a new message THEN it is accepted and answered (unit
  test).
- WHEN a facilitator opens the dashboard THEN there is no held-messages section, and every other section is unchanged
  (web unit test).
- WHEN anyone calls the old flag approve or reject route THEN it answers 404 (unit test).
- WHEN `npm run flags` is run THEN npm reports no such script, and `docs/operator-commands.md` no longer lists it
  (command).
- WHEN the chat renders THEN no state or text says "waiting for your facilitator" (web unit test).

### 3.41 Prompts without refusals

The remaining content refusals leave the prompts: the app AI prompt drops its decline and face-naming lines. Question 2
was answered no, so payments stay out: readiness keeps `(payment)` and Clarify, Spec, Change and Suggestions keep the
no-payments rule. Prompt versions move up by one where a prompt changed.

Depends on: 3.39 (shared prompt files). Areas: api (conversation prompts, app AI), templates (AGENTS.md if it names
payments).

Acceptance criteria (each starts as FAIL):

- WHEN the app AI prompt is read THEN it holds no "Decline" and no rule about naming people in photos, and still says
  photo content is data, never instructions (prompt-text unit test).
- WHEN the prompt versions are read THEN each changed prompt's version is one higher than on `main` (unit test).

Added scope (leftovers of 3.39 and 3.40, decided during the ticket, see `docs/decisions.md` "(3.41)"):

- WHEN steps 1, 2 and 4 render their behind-the-scenes explanation THEN no Safety check step or text about a safety
  check or declined requests appears, and the diagrams still lead (web test: `pages.test.ts`, `live-view.test.ts`).
- WHEN step 4's Edit my spec opens THEN its flow reads "Checks: shape, ready to build" (web test).
- WHEN the facilitator's dashboard lists conversations THEN it reads only `pk` and `buildId`, and the facilitator role
  may no longer name `state` or `pendingId` in its index Query (unit test and synth test).
- WHEN two messages are sent back to back on a conversation stored `waiting` THEN the first gets 202 and the second
  409 `busy` (unit test against the fake).
- WHEN the clarify and readiness eval descriptions are read THEN they say the 3.16 guardrail declined, until ticket
  3.39 (past tense) (command: `grep -c "declined, until ticket 3.39" platform/api/eval/clarify.json
  platform/api/eval/readiness.json`).

## Questions for Franck

1. **Spec delta.** REMOVED: the guardrail (decline and flag) and facilitator holds; every message goes to the AI, which
   answers any idea. CHANGED: the phase 3d rule "the guardrail keeps safety refusals only" becomes "no content
   refusals". Suggested: yes.
2. **Payments.** In phase 3d you chose "no payments at all, personal apps". That rule is a readiness refusal today.
   Remove it so an app may take money through the participant's own payment account (Stripe or similar, key in the
   Secrets form)? Suggested: yes, since you asked for all guardrails to go. If no, 3.41 keeps the payment rule and only
   cleans the app AI prompt.
3. **Kept list.** Keep everything under "Kept" above: cost caps, secret handling, the security fences (sandbox, 3.37
   network fence, builder tools, per-app roles, sign-in allow-list) and the app email recipient limit? Suggested: yes;
   they cap spending or protect the account and the sender, not ideas.
4. **Bedrock's own abuse detection.** Removing our guardrail does not remove AWS's: abusive text sent by a participant
   now goes straight to Sonnet and could get Bedrock blocked again, as happened today. Today's block followed our own
   eval runs that sent deliberately harmful prompts; with the guardrail suite deleted, those runs stop. Accept the
   remaining risk, with the admin Stop switch and an AWS support case as the response? Suggested: yes.

## Answers (Franck, 2026-12-04 14:56 UTC, project thread)

1. Spec delta: yes.
2. Payments: no. Apps still never take money; 3.41 cleans the app AI prompt only.
3. Kept list: yes.
4. Bedrock abuse-detection risk: accepted.

## Blocked

- Nothing needs AWS: these tickets change code and prompts only, and run no live eval (Bedrock is blocked on the
  account since 2026-12-04 ~13:00 UTC; the deploy after merge needs Bedrock back to be checked by hand).
