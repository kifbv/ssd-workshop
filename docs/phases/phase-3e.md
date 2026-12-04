# Phase 3e: The builder checks its work and never invents data

Spec sections: 3 (steps 2 to 4: spec, build, change), 5 (security). Spec:
[AI Workshop Platform: Spec](https://claude.ai/artifact/6mNkKPKQysWNoj7eL6Gyus). Status: questions answered by Franck 2026-12-04 10:44 UTC ("yes to all"); ready for approval.

## Why

Trigger: Franck's test app `francky` (2026-12-04), a 3D globe where a temperature slider shows flooded land and a
tooltip names the country under the cursor. He had built the same app outside the workshop without trouble. In the
workshop, all three builds (one build and two changes, about $3.20) ended "ok", but the app did not work:

1. **The spec promised work the builder cannot do.** SPEC.md said the flood shapes and country figures are
   "pre-calculated from NASA SRTM and GPW data when the app is built". The builder only reads and writes files and
   reads web pages: it cannot download or process a dataset. It made the numbers up (56 countries) and drew countries
   and floods as rough latitude and longitude rectangles.
2. **A bug nobody saw.** The code that places points on the globe was mirrored compared with the Earth picture: the
   Netherlands' hover area sits in the Pacific. The builder cannot open the page, so it never saw this.
3. **The change AI asked for a check that cannot happen.** Change 2 wrote "the builder must verify that the tooltip
   position matches the cursor" into SPEC.md. The builder rewrote the rectangles ($1.67) and kept the bug.

Outside the workshop, Claude Code could run commands, fetch real data files and open the page. Inside it, the builder
works blind. None of the three causes is specific to globes: any app with real-world data, an outside service, a
library or anything interactive can fail the same way.

## The fix

```mermaid
flowchart LR
  idea[Participant's idea] --> spec[Spec and Change AI<br/>promise only what can be built<br/>data: typed, loaded or labelled estimate]
  spec --> builder[Builder AI<br/>real data, proven libraries]
  builder -->|check_page| check[Headless browser in the build<br/>errors, failed loads, screenshots,<br/>clicks and typing]
  check -->|what it saw| builder
  builder --> final[Runner's final check<br/>one fix round if errors]
  final --> live[Published app<br/>+ note on step 3 if errors remain]
```

Three generic changes, none about one kind of app:

- **Specs promise only what can be built** (3.35). The data an app shows comes from what its visitors type, from a
  public file or service the page loads while it runs, or from a short list the builder writes by hand and the app
  labels as approximate. Specs describe what visitors see, never instructions to the builder.
- **The builder uses real data and proven libraries** (3.36). It never presents invented figures as real, and it uses
  a well-known library for hard parts (maps, globes, 3D, charts, dates, physics) instead of its own maths.
- **The builder sees its page** (3.37, 3.38). A `check_page` tool opens the app in a headless browser, the same way the
  build eval already does, and answers with errors, failed loads and screenshots, after clicks and typing the builder
  asks for. The runner runs the same check at the end.

## What it covers, and what it can't

| Kind of app | Typical failure today | Caught by |
| ----------- | --------------------- | --------- |
| Data-heavy (statistics, rankings, science, history) | Figures invented and shown as real | 3.35 (spec names a source or says "estimate"), 3.36 (load it or label it) |
| Outside service (weather, transport, any public API) | Wrong address, wrong data shape, CORS or the security policy blocks it, page stays blank | 3.37 (failed and blocked requests, empty screen in the screenshot) |
| Library from a CDN (map, chart, 3D, game engine) | Wrong file or version, library throws, nothing drawn | 3.36 (proven library), 3.37 (load errors, screenshot) |
| Interactive (quiz, game, form, slider, drag) | A button does nothing, a script error after a click, a value that never updates | 3.37 (the builder clicks, types and hovers, then reads errors and screenshots) |
| Looks (theme, background photo, fonts) | Picture missing, unreadable text | 3.37 (screenshot at 375 and 1280 px) |
| Phone layout | Things off screen or overlapping | 3.37 (375 px screenshot) |
| Saving, photos, AI in apps | A call that fails | 3.37 (stand-in workshop services, as in the build eval) |

What it cannot promise:

- **Wrong logic that looks right.** A wrong formula, a sort in the wrong order or a mirrored globe shows no error. The
  builder may notice it in a screenshot (a tooltip naming the wrong country), but only if it tries that case and
  looks closely. This phase makes such bugs much less likely, not impossible.
- **Accuracy of real data.** The app shows what the public source says. Large calculations from raw scientific
  datasets (like francky's flood shapes from elevation data) stay out of reach: the spec offers a public source if
  one exists, or labelled estimates.
- **Server code, secrets and emails** are not run in the check (it answers "not run in the check"), because running
  AI-written server code inside the builder would need the participant's secrets and more rights. The page around
  them is checked.
- **Long flows** of many steps: the builder checks the main paths, not every path.

## Tickets

Order: prompts first (cheap, visible at once), then the check tool, then the runner's final check.

### 3.35 Specs promise only what can be built

The shared spec rules (Spec, Change, Suggestions, Clarify) say where an app's data comes from: what visitors type, a
public file or service the page loads while it runs (named when the AI knows one), or a short hand-written list
labelled as approximate. They never promise calculations "when the app is built" from raw datasets, and never address
the builder ("the builder must verify"). When a participant reports a bug, the change list states the behaviour
visitors should see and marks it as a fix.

Depends on: none. Areas: api (conversation prompts), eval.

Acceptance criteria (each starts as FAIL):

- WHEN the spec eval sends francky's idea (a globe showing flooded land per temperature with country figures) THEN the
  spec names a public source loaded while the app runs or says the figures are approximate, and holds no "calculated
  when the app is built" promise (eval).
- WHEN the spec eval sends a statistics idea ("population of every country since 1960") THEN the spec names a public
  source or labels the figures approximate (eval).
- WHEN the change eval sends a bug report ("the tooltip shows the wrong country") THEN the new spec and the change
  list describe what visitors see, the change list marks it as a fix, and neither holds "builder", "verify" or "test"
  as an instruction (eval).
- WHEN any existing spec, clarify, readiness or guardrail eval case runs THEN it still passes (eval).

### 3.36 Builder: real data, proven libraries, honest notes

AGENTS.md (template) and the build and change prompts say: never show invented figures as real; load real data from a
public https source whose address and shape were checked with WebFetch; when none exists, write a short list, label it
"approximate" in the app and in README.md; use a well-known library for maps, globes, 3D, charts, dates and physics
instead of hand-written maths; treat a change marked as a fix as a bug to find, not a feature to add.

Depends on: none (3.35 for the eval cases that start from a conversation). Areas: templates, builder, eval.

Acceptance criteria (each starts as FAIL):

- WHEN the build eval builds a statistics app from a spec naming a public source THEN app.js loads that source at
  run time and holds no table of more than 20 hand-typed figures (eval check on the files).
- WHEN the build eval builds a spec whose figures are labelled approximate THEN the page shows the word
  "approximate" (or the spec's language equivalent) next to them and README.md says so (eval).
- WHEN the build eval builds francky's spec (replayed as a fixture) THEN the app uses a globe or map library from a
  CDN (eval check: a script tag of a known library), and hovering three known countries in Playwright shows their names
  (eval).
- WHEN a change build gets an older repository whose AGENTS.md lacks the new rule THEN the prompt still carries it
  (unit test on `buildPrompt` and `changePrompt`).

### 3.37 Page check tool for the builder

An in-process tool, `check_page`, that the builder can call while it works. It serves the workspace files under the
apps' security policy and sandbox, with stand-in workshop services (data, media, AI, edit link) taken from the build
eval's harness, runs the actions the builder asks for (click, type, hover, press, scroll, wait), and answers with
uncaught errors, console errors, failed and blocked requests, and screenshots at 375 and 1280 px. Chromium is added
to the builder's image. The prompts ask the builder to check the main screens and its main interaction before it stops.

Depends on: answers to questions 1 and 2. Areas: builder, infra (image, task memory), eval.

Acceptance criteria (each starts as FAIL):

- WHEN the builder calls `check_page` on an app whose app.js throws at start THEN the answer holds the error message
  and file line (test).
- WHEN the app loads a script, style or data file that answers 404 or is blocked by the policy THEN the answer lists
  its address and the reason (test).
- WHEN the builder asks to click a button, type in a field or hover an element THEN the screenshots and errors are
  taken after those actions, and an action on an element that does not exist is reported, not thrown (test).
- WHEN the page asks for 127.0.0.1, localhost, a private address, 169.254.x.x (task metadata) or any http: address
  THEN the request is refused and listed (test), so the page cannot reach the Bedrock proxy or the task's credentials.
- WHEN a build calls `check_page` more than 12 times or a check runs longer than 30 s THEN the tool answers a short
  refusal and the build goes on (test).
- WHEN a build runs THEN the build log records how many checks ran and how many errors each found, never page text,
  addresses typed or screenshots (test).
- ~~WHEN the build eval builds an app seeded with a script error and a wrong library address THEN the finished app
  opens with no error (eval).~~ Dropped (Franck, 2026-12-04: no build evals).
- WHEN the builder image is built THEN Chromium starts in it as the non-root user (`docker build` and a smoke run in
  CI or the deploy workflow).

### 3.38 Final check by the runner, and a wider build eval

After the builder stops, the runner runs the same check (no actions, both widths). If it finds errors, the builder gets
one more turn with the list to fix them; whatever the second check finds is recorded on the build, and step 3 shows the
participant "The app was published, but it still shows an error. Ask for a change and describe what you see." The build
eval gains cases for every row of the table above.

Depends on: 3.37, answer to question 3. Areas: builder, api (build record, step 3 text), web, eval.

Acceptance criteria (each starts as FAIL):

- WHEN the final check finds no error THEN the build publishes as today and no fix turn runs (test).
- WHEN the final check finds an error THEN the builder gets one fix turn with the error list, and the check runs once
  more (test).
- WHEN errors remain after the fix turn THEN the build publishes, the build record holds the error count, and step 3
  shows the note (test, web test at 375 px).
- ~~WHEN the build eval runs THEN it holds at least one case each for data-heavy, keyless outside service, CDN library,
  interactive (a quiz with a score), look and francky's globe, and every case opens with no error (eval).~~ Dropped
  (Franck, 2026-12-04: no build evals).
- ~~WHEN the live check in infra/README.md is followed (rebuild `francky` with a change) THEN the globe shows flooded
  areas where the Earth picture shows coasts and the tooltip names the country under the cursor (live check, Franck).~~
  Dropped (Franck, 2026-12-04: no build evals).

## Questions for Franck

1. **Chromium in the builder.** The builder's image grows by about 350 MB (builds start 10 to 30 s later while the
   image downloads) and the task needs 4 GB instead of 2 GB. Cost: under $0.01 more per build for memory, plus about
   $0.05 to $0.15 of model use for the screenshots the builder reads. No new AWS service. Suggested: yes.
2. **Security: AI-written page code runs inside the build.** Today the builder never runs what it writes. With the
   check, the app's page runs in Chromium inside the builder task. Mitigations: the page may reach only https
   addresses on the public internet (never localhost, private addresses or the task metadata address, so not the
   Bedrock proxy or the task's credentials), the browser holds no cookie, key or token, it runs as the non-root user,
   and each check stops after 30 s. Remaining risk: a page could use the builder task's internet access for 30 s (as
   WebFetch already can), and Chromium inside Fargate runs without its own sandbox (Fargate does not allow it).
   Suggested: accept with these mitigations.
3. **Errors left after the fix turn.** Suggested: publish anyway with the note on step 3, so the participant sees
   their app and can ask for a change. Alternative: fail the build, so the participant sees no app until a change fixes it.
4. **Estimates in apps.** When no public source exists, the app may show hand-written figures labelled
   "approximate". Suggested: yes. Alternative: the spec AI refuses such figures and the app shows only what it can
   load (some ideas, like francky's, would lose their numbers).

## Answers (Franck, 2026-12-04 10:44 UTC, project thread: "yes to all")

1. Yes: Chromium in the builder image, task memory 4 GB.
2. Accepted, with the mitigations listed.
3. Publish with the note on step 3.
4. Yes: hand-written figures allowed when labelled "approximate".

Recorded in `docs/decisions.md` (Phase 3e).

## Blocked

- francky's app: once 3.38 is live, a change ("fix the flooded areas and the tooltip") rebuilds it; until then a
  change would hit the same blind spots.
