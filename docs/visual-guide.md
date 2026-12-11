# Visual guide

**Summary.** The locked design of the factory UI: uchu is the colour source, each phase has its own colours, tags, scales, decision cards and buttons read only their own tokens, and nothing here changes without the owner's approval. The reference page is [`web/design-preview.html`](../web/design-preview.html) (served at `/design-preview.html`), its render is [docs/design/design.png](design/design.png), and `test/design-lock.test.mjs` fails on any change.

## The lock

The design was settled with the owner on 2026-11-29 and is locked:

- **Lock test.** `test/design-lock.test.mjs` extracts every design token (`--chip-*`, `--phase-*`, `--btn-*`, `--ship-*`, `--danger-*`, `--notice-*`, in both themes) and every rule for tags, phase circles, the line legend, decision cards, buttons, message edges and notices from `web/styles.css`, and compares them with `test/fixtures/design-lock.txt`. Any difference fails, naming the token or rule that moved.
- **Reference page.** `web/design-preview.html` renders every tag, scale, phase circle, the legend, the three notices, every decision card with its buttons, Ready to ship and the new-issue form, in both themes, with the real stylesheet and the app's classes.
- **Pixel test.** `test/design-pixels.test.mjs` renders `design-preview.html?static` (every animation stopped, reduced motion forced) with the headless Chrome in the worker image (`/opt/chrome-headless-shell/chrome-headless-shell`, Chrome for Testing) and compares it with `docs/design/design.png`, writing `design.new.png` when they differ. It needs the worker image's pinned headless Chrome (`/opt/chrome-headless-shell/chrome-headless-shell`, or `FACTORY_CHROME`); elsewhere it skips and says to run it through the worker image. The lock test runs everywhere. When Integrate lands a patch that changes `web/styles.css`, `web/design-preview.*` or `docs/design/` and the test skipped, it does not block the landing: the issue and the Integrate log say "design pixel test skipped (no Chrome); docs/design/design.png not verified", so run `npm run design:check` by hand. `npm run design:check` runs the same comparison by hand.
- **Always available.** The design preview is part of the live app at `/design-preview.html`.
- **Changing it.** Only with the owner's approval: change `web/styles.css`, update this page, then run `npm run design:lock`, which rewrites the snapshot and the reference render. The reference must be rendered by the worker image's Chrome, so run it there; to verify, use the command the pixel test prints when it skips: `docker run --rm -v "$PWD":/repo -w /repo --entrypoint npm jaiph-factory/worker:latest run design:check`. The same command with `design:lock` in place of `design:check` regenerates the reference. `FACTORY_CHROME` points the tests at another copy of that Chrome.

## Source

Colours come from the [uchu](https://uchu.style/) palette, defined once as `--uchu-<hue>-<1..9>` in OKLCH. Tokens use a flat uchu step wherever the design says so; the few blends are named below. Three named exceptions are not uchu: the `--diff-*` tokens (standard diff colours), the `--ship-*` tokens (the pre-uchu slate blue of Ship), and `--surface` in the light theme, which is white so panels stand out from the page. A test scans the stylesheet for any other literal.

## Tags

Every tag starts with a capital letter (`chip()` in `web/lib/format.js` does it). Each kind of tag reads only its own tokens, defined separately in the light `:root` block and the `[data-theme="dark"]` block, so no outer rule can tint it.

### Safety and priority, 1 to 10

The pre-uchu scale on uchu colours, as an attention step. Safety takes step 11 − safety, so safety 10 is the plain tag and safety 1 is red. Priority uses the same scale: lowest 1, low 3, medium 5, high 8, very high 10.

| Step | Light (fill / text / border) | Dark |
| --- | --- | --- |
| 1 (the plain tag) | gray-2 / yin-6 / gray-3 | yin-8 / gray-6 / yin-7 |
| 2 | gray-2 / yin-7 / gray-4 | yin-8 / gray-5 / yin-6 |
| 3 | gray-2 / yin-8 / gray-5 | yin-8 / gray-4 / yin-5 |
| 4 | gray-2 / yin-9 / gray-6 | yin-8 / gray-2 / yin-4 |
| 5 | gray-2 / yin-9 / gray-8 | yin-8 / gray-1 / yin-3 |
| 6 to 9 | drift to uchu red: text mixes red-6 into yin-8 at 20, 40, 60, 80%; the fill and border drift the same way from the plain tag toward step 10 | the same with red-2 |
| 10 | 12% red-6 tint of gray-1 / red-6 / 35% red-6 into gray-3 | 18% red-2 tint / red-2 / 35% red-2 |

Up to step 5 only the text and border strengthen on the plain fill. The red blends are in oklab, so no hue drifts toward violet.

### Scores, 1 to 10

Confidence and quality are a scale from poor (red) through average (yellow) to good (green). Every step is derived from four anchors built like step 10 (the hue as text, a 12% tint as fill, a 35% blend as border): red (the same as step 10), orange, yellow and green.

| Step | Fill and border | Text (light) |
| --- | --- | --- |
| 1 | red (step 10) | red-6 |
| 2 | half red, half orange | red-6 |
| 3 | orange | orange-7 |
| 4 | 40% orange, 60% yellow | orange-7 |
| 5, 6 | yellow | yellow-8 |
| 7 to 10 | yellow toward green | green-7 |

Text is flat within each zone; only the fill and border carry the gradient. Dark mode uses red-2, orange-2, yellow-2 and green-2 as text.

### Phases

The phase tag and the phase circle on the Floor share one set of tokens, `--phase-<phase>-bg`, `-line` and `-ink`, the same in both themes:

| Phase | Fill | Border | Text |
| --- | --- | --- | --- |
| Triage | pink-6 | pink-8 | white (gray-1) |
| Plan | purple-4 | purple-8 | white |
| Build | blue-4 | blue-8 | white |
| Review | yellow-7 | yellow-9 | white |
| Integrate | orange-6 | orange-8 | white |
| Done | green-7 | green-8 | white |

Phase circles are 46px, wide enough for a four-digit count. Phase tags and filled circles carry a soft drop shadow (`--phase-shadow`) and text shadow (`--phase-text-shadow`). An empty circle is grey for every phase, Done included. New and Closed keep their own look.

### Issue states

A state that names its phase takes that phase's tag style; the rest keep their own:

| State | Style |
| --- | --- |
| Queued, Ready to build, Waiting for agent review, Changes approved, Undone, Rejected, Split | plain grey |
| Triaging, Needs your answer | Triage |
| Needs your approval | Plan |
| Building | Build |
| Agent review, Needs your review | Review |
| Integrating | Integrate |
| Done | Done |
| Delegated | the running blue, white text, darker border, drop shadow |
| Needs attention | solid red-6, red-8 border, white text, drop and text shadow |

Needs your answer, Needs your approval and Needs your review lead with **?** in a ring, Needs attention with **!** in a ring: 14px, the ring in the text colour, a bold 12px mark, still. A state with a run in flight (Triaging, Building, Delegated, Agent review, Integrating) shows a 6px solid dot in the text colour, pulsing gently (still under `prefers-reduced-motion`).

### Other tags

| Tag | Style |
| --- | --- |
| Run statuses | soft, from their own `--run-*` tokens: Running blue-1 / blue-3 / blue-7 (fill / border / text) with the live dot, Succeeded green-1 / green-3 / green-7; in dark yin-8 with a blue-7 or green-7 border and blue-3 or green-3 text. Failed and Interrupted red, Cancelled grey |
| Shipped | the Ship button's slate blue (`--ship-*`) |
| Capacity (Usage panel) | plain grey, for every tier, on hold and held |
| Status tones elsewhere | `you` amber, `run` blue, `ok` green, `bad` red, `hold` orange, `agent` violet, `yellow` (Gap), plain grey for anything without meaning |

## Verdicts and run cards

The Merge card's recommendation is a grey uppercase label followed by the verdict as bold uppercase words (`verdictText` in `web/lib/format.js`): approve in green-7, reject in red-6, anything else in yellow-8 (dark: green-3, red-3, yellow-4). The patch header shows the reviewer verdict as a tag: `Agent: Approve` in the run-succeeded green, `Agent: Reject` red, any other verdict yellow, and a grey `Agent: Not reviewed yet`. The `+insertions` and `Check passed` tags use the same run-succeeded green; `−deletions` stays red. The Merge card reads "Recommended: Approve and merge" (the button it points to) on its own line with space above and below.

A run card in History leads with its phase tag (Review, Build, Integrate), or a plain grey tag for a run outside the phases (Sync), then its run status and the facts.

## Line legend

The markers under the phase circles and in the legend are 14px and grey: agent working is a ringed dot whose fill pulses between 70% and 20%, waiting for you is a ring with a bold **?** (still), waiting for another issue is a dotted ring, waiting for a slot a plain ring. Only running work moves.

The legend is a row below the stages at every width. A gray **?** button at the panel's top right (no underline, a 32px round target; its label and tooltip say **Hide legend** or **Show legend**) toggles it; the choice is kept in this browser (`jaiph-legend`) and applies on the Floor and Issues pages.

## Decision cards

Each card is shown on the issue page in one state, with its heading in uppercase grey 18px:

| Card | State | Border and left edge | Buttons |
| --- | --- | --- | --- |
| The agent has a question | Needs your answer | Triage | Approve (green) until text or a comment is added, then Send answer (Triage); Reject issue |
| Approve this plan? | Needs your approval | violet | Approve plan (approve green), Edit plan, Send feedback (violet), Reject |
| Merge this patch? | Needs your review | Review | Approve and merge (approve green), Request changes (Review), Reject |
| Accept the child's result? | Needs your review, delegated | Review | Approve (approve green), Reject |
| Needs attention | Needs attention | red | Retry (black), Send back to build, Reject issue, Retry on clean base |

The question, the plan and the patch summary are prose in the regular text colour; only a card's lead line and failure text are grey. The Needs attention card's heading is the state; the failure ("The build did not finish") follows it.

## Buttons

Non-primary buttons stay white. A coloured button reads only its own tokens, `--btn-<kind>-bg`, `-line`, `-ink`, `-hover-bg` and `-hover-line`, per theme. All carry the tags' text shadow and go one or two uchu steps lighter on hover.

| Kind | Fill / border | Hover | Buttons |
| --- | --- | --- | --- |
| `approve` | green-6 / green-7 | green-5 / green-6 | Approve plan, Approve and merge, Approve, Send (new issue) |
| `go` | green-9 | green-7 | Resume |
| `triage` | the Triage tag | pink-5 / pink-7 | Send answer |
| `plan` | purple-5 | purple-4 | Send feedback |
| `review` | the Review tag | yellow-6 / yellow-8 | Request changes |
| `dark` | yin-9 | yin-7 | Retry on a Needs attention card |
| `ship` | slate blue `#3a4655`, white text | brightens | Ship |

Reject buttons are white with red text; their shortcut sits on red-1 in light and on the usual grey inset in dark. A message box takes its send button's border colour: `edge-triage`, `edge-plan`, `edge-review`, `edge-approve` (new issue).

## Top bar and background

In light mode the page background is a 135° gradient from white (`#ffffff`, the surface) to uchu gray-2 (`#e3e5e5`); Appearance's Reset to default sets the same (`DEFAULT_BACKGROUND` in `web/views/appearance.js`). The top bar is the white surface at 92% (`--top-bg`), the dark one the page colour at 88%. The current tab is underlined in the Build fill (`--tab-active-line`), in the top bar and in every in-page tab row: the Floor's Usage, Run stats and End to end stats, and the Issues, run and Flows tabs. Next to the tabs, Floor shows the running count as a Build tag with the live dot, and Issues shows how many issues wait for you as a Needs your review tag with the ringed **?**.

## Notices

Every notice is built by `notice(severity, …)` in `web/lib/dom.js` (severity may be `{ severity, at, kind }`): a box coloured by severity, never a phase colour, from flat uchu steps in its own `--notice-*` tokens per theme. Its text comes first, on one line cut with an ellipsis; clicking the text shows the whole message. A notice wraps: Buttons (Dismiss and the like) and Details sit after the text, and drop to their own line below it when the row is narrow. A notice with no text says "Something needs your attention, but no details were given.", never only buttons.

Inside a `.stack` (the Floor), notices drop their bottom margin (`.stack > .notice, .stack > .notice-fold, .stack > .more-notices`) so the gap below them equals the stack gap.

**Time and placement.** Every notice ends in a muted relative time ("12 min ago", the exact `YYYY-MM-DD HH:MM` as its title): the time in `at` when it has one, else when the same message was first drawn. An info `event` notice (the watchdog's routine ones) is hidden once `NOTICE_EXPIRY_MS` (ten minutes, in `web/lib/dom.js`) has passed, unless its condition still holds; errors, warnings and `condition` notices never expire and stay while they hold. Dismiss hides at once. `placeNotices` in `web/views/chrome.js` places every notice of every severity, none folded, in the order they were posted, oldest first (ties keep the order drawn). They sit at the top of the page, directly below the flow widget on pages that show it; on the Floor they are the first children of the left column, below the flow and above Needs you; the issue page puts them above its header. The page-level error (an action that failed, or a refresh that failed after the first paint, with **Dismiss**) is one of these notices and sits with them; only a page that draws no notices (Runs, a run, Help) shows it above the page instead. A refresh error stays until a refresh the server answers, or **Dismiss**; redrawing the page from cached answers does not clear it.

| Severity | Light (fill / border / text) | Dark (subtle) | Use |
| --- | --- | --- | --- |
| `error` | red-1 / red-6 / red-8 | yin-8 / red-7 / red-2 | Something stops work: worker down, a stopped sync, the last error, missing workflows, a failed refresh |
| `warning` | yellow-1 / yellow-7 / yellow-9 | yin-8 / yellow-8 / yellow-4 | Work waits or needs a look: paused, setup, capacity, budget, no token |
| `info` | gray-1 / gray-4 / gray-9 | yin-8 / yin-6 / gray-4 | Everything else |

## Diffs

Diffs keep standard diff colours: the `--diff-*` tokens hold fixed values per theme and are used only under `.diff-body`.
