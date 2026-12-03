# Phase 3d: Freer specs (looks, pictures, bigger apps)

Spec sections: 3 (steps 1, 2 and 4: what a participant may ask for), and the phase 3b rules for photos, voice and AI.
Spec: [AI Workshop Platform: Spec](https://claude.ai/artifact/6mNkKPKQysWNoj7eL6Gyus).
Status: draft 2026-12-03, waiting on Franck's answers.

Goal: what a participant asks for about how the app looks (a background picture, a theme, colours, a font style,
drawings, decoration) reaches the spec as they said it and is built. The size limits that make specs feel cramped
are loosened. Nothing new is paid for and the security rules (sandbox, no keys, no outside scripts) stay.

Why: tester `pierrel` asked for a background image on 2026-12-01. The change AI wrote "a cycling-themed dark
background with bike icons" into the spec, and the builder made the app dark green with small bike icons
([commit 65b488a](https://github.com/ssd-workshop-apps/ssd-pierrel/commit/65b488a)). Nothing in the spec rules
lets a picture be used just for decoration, colours are "small details that get defaults", and AGENTS.md has
no rule for a picture or a theme. Franck, 2026-12-03: "we need to relax the spec rules a lot".

How a wish travels today and after this phase:

```mermaid
flowchart LR
  wish[Participant: a photo of the Pyrenees<br/>as background] --> ai[Spec or change AI]
  ai -->|today: rewritten as a colour| spec1[SPEC.md: dark background]
  ai -->|after: kept as said| spec2[SPEC.md: ## Look<br/>photo of the Pyrenees as background]
  spec2 --> builder[Builder: AGENTS.md rule Look]
  builder -->|drawn picture| svg[images/background.svg]
  builder -->|real photo| wiki[Free photo from Wikimedia Commons]
```

What the app can carry for its look, with the tools it already has (no new service):

- colours, a theme, gradients and patterns, written in `style.css`;
- drawn pictures and icons the builder writes as SVG files (`images/*.svg`) or inline SVG;
- real photos from Wikimedia Commons, shown from their https address (the apps' CSP already allows `img-src https:`);
- fonts: only the phone's own fonts (the CSP refuses outside fonts and the builder writes only text files), so a
  "handwritten" or "rounded" wish gets the closest system font;
- animations and transitions in CSS.

## Spec delta (needs Franck's yes, question 1)

- ADDED, step 2 and step 4: the participant may ask for how the app looks: colours, a theme, a background picture or
  photo, drawings and icons, a font style, decoration and simple animations. The spec keeps these wishes in an
  optional "## Look" section, in their words. A real photo comes from Wikimedia Commons; anything else is drawn.
- CHANGED, spec format: two to six screens (was two to four), about 450 words (was 300), four to fourteen boxes in
  the diagram (was four to ten). Step 4 may take up to three small changes in one message (was one).
- CHANGED: colours and looks are no longer "small details that get defaults" when the participant states them; they
  are still never asked about in step 1.
- Unchanged: no logins, payments, keys, outside scripts or fonts, sending messages, other AI, servers, videos.

## Tickets

### 3.29 Spec and change prompts keep looks

The shared spec rules get the optional "## Look" section and a rule on what looks can hold; the spec, change, clarify
and readiness prompts learn it, and the size limits move to the numbers above. `checkSpec` accepts the optional
section (after "Data it keeps"), and the step 2 and step 4 pages show it like the other sections.

Depends on: none. Areas: api (conversation prompts, `spec.ts`), web, eval.

Acceptance criteria (each starts as FAIL):

- WHEN a spec has "## Look" after "## Data it keeps" THEN `checkSpec` returns no problems, and WHEN it has it anywhere
  else or twice THEN `checkSpec` names the problem (unit test).
- WHEN the step 2 conversation eval asks "put a photo of the Pyrenees as the background" THEN the new spec's Look
  section names a background photo of the Pyrenees, not only a colour (prompt eval, 3 of 3 runs).
- WHEN the step 4 change eval asks the same on a live spec THEN the proposed spec keeps the wish as a picture and the
  "What changes" list names it (prompt eval, 3 of 3 runs).
- WHEN the readiness eval gets a spec with a Look section (photo background, theme, font style) THEN it answers ready.
- WHEN a spec asks for an outside font, an outside script or a video background THEN readiness answers not-ready with
  a simpler version (eval).
- WHEN a spec has six screens THEN `checkSpec` and readiness accept it; WHEN the change AI gets three small changes in
  one message THEN it makes all three (eval).
- WHEN the step 2 and step 4 pages show a spec with a Look section THEN it is shown under its heading at 375 px with no
  console error (Playwright).

### 3.30 Builder carries out the look

AGENTS.md gets a "Look" rule: follow the spec's Look section; pictures as SVG files or Wikimedia Commons photos (found
with WebFetch, shown by https address, with text kept readable over them); the closest system font; a fixed theme may
replace the light and dark pair of rule 10 as long as contrast holds. The builder's change prompt says a look change
may touch every screen's styles.

Depends on: 3.29. Areas: templates, builder, eval.

Acceptance criteria (each starts as FAIL):

- WHEN the build eval builds an example whose Look asks for a photo background THEN the published page shows a
  background image from an https address or an `images/` file on every screen (Playwright: computed
  `background-image` is not `none`), with no console error.
- WHEN the example asks for a drawn picture (for example mountains) THEN the app holds an SVG file or inline SVG with
  it and passes the deploy check.
- WHEN text sits over the picture THEN its contrast is at least 4.5:1 against the colour behind it (eval check on the
  text's own background or overlay).
- WHEN the change eval asks for a background picture on a live app THEN the change build adds it and keeps the app's
  data and screens working (existing change checks pass).
- WHEN a spec has no Look section THEN the build eval suite passes as before (whole suite once; no new picture or
  theme appears in 5 of 5 runs of a plain example).

### 3.31 Participant's own picture as the app's look (only if question 3 is yes)

In step 4 the builder of an app may upload one photo of their own to use as the app's background or header picture;
it is kept in the media store with the app's other photos and named in the spec's Look section.

Depends on: 3.29, 3.30. Areas: api, web, builder, eval. Blocked until question 3 is answered.

Acceptance criteria (each starts as FAIL):

- WHEN the app's builder uploads a picture in step 4 THEN it is kept under the app's media (same limits and metadata
  removal as 3.18) and the spec's Look section names it.
- WHEN another participant or a signed-out caller tries the upload THEN the API refuses it (401 or 404).
- WHEN the change build runs THEN the published app shows that picture by its media address.

## Questions for Franck

1. Approve the spec delta above (looks kept as said, optional "## Look" section, 2 to 6 screens, about 450 words,
   up to 3 changes per message)? Suggested: yes.
2. A real photo for a look comes only from Wikimedia Commons (free, public, no key); other photo sites are refused.
   Suggested: yes, Wikimedia Commons only, since its licences allow reuse and its addresses are stable.
3. Should a participant be able to use their own photo as the background (ticket 3.31)? Suggested: not now; build 3.29
   and 3.30 first and add it if testers ask, because it needs a new upload on the workshop page and is public to
   anyone with the app's link.
4. Loosen anything else that testers hit? Candidates, each its own spec delta: uploads of documents (PDF) next to photos;
   embedded videos (YouTube), which needs a CSP change; more than 10 MB of data. Suggested: none in this phase; tell me
   which ones you want and I add a ticket.
5. Once merged, should pierrel's app be rebuilt for them (a change build with "use a photo of the Pyrenees as the
   background")? Suggested: no, let pierrel ask again as a test of the new rules.

## Blocked

- 3.31 waits on question 3.
