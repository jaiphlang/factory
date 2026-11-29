# UX review

**Summary.** A read of every top-level factory screen (code and UI tests, not a running build) against Nielsen's heuristics and this repository's ui-density skill (expert profile in AGENT.md). The owner gets one prioritised list of small fixes: remove, simplify, group or reword. Nothing here is implemented.

Audience: maintainers who use the factory daily. Sources: Nielsen Norman Group, *10 Usability Heuristics for User Interface Design*; [ui-density](../skills/ui-density/SKILL.md) (navigation, tables, history, boards; WCAG 2.2 AA floor). Effort: **S** hours, **M** a day. Follow-ups: **A** I-0341 (bugs and status), **B** I-0342 (nav and Settings), **C** I-0343 (density), **D** I-0344 (wording), **E** I-0345 (accessibility). U-11, U-19 and U-22 stay in this table only.

## Top 10

1. **U-01.** Previous/Next on the issue page go to the issues list, not the neighbour issue.
2. **U-02.** A missing issue is a raw error banner with no way back.
3. **U-03.** After the first paint, a failed refresh shows nothing.
4. **U-07.** Nine ungrouped top-bar destinations; Help is already `?` and Search.
5. **U-04.** Issues opens on Needs you; when that list is empty there is no next action.
6. **U-05.** Needs-attention issues are a muted line under the Floor line, not on it.
7. **U-10.** Issue History is oldest-first and always fully open.
8. **U-08.** Settings is eight groups of policy, paths and appearance.
9. **U-13.** Every page except Floor and Issues stacks every factory-stop banner.
10. **U-18.** Floor and Issues have no `h1`; the document title never names the page.

## Findings

Ordered by severity, then effort. Criterion names the heuristic or ui-density cap. Status marks dropped, not planned, or already planned work.

| Id | Sev | Effort | Page | File | Criterion | Fix |
|---|---|---|---|---|---|---|
| U-01 | high | S | Issue | `web/views/issue.js` `pager` | Nielsen: consistency, wayfinding | Point Previous/Next at `#/issue/:id`, matching `mod+←`/`mod+→`. **A** |
| U-02 | high | S | Issue | `web/app.js` | Nielsen: error recovery; full-area 404 | Heading, one sentence, primary Go back to Issues. (Run 404 already does this.) **A** |
| U-03 | high | S | Chrome | `web/app.js` `refresh` | Nielsen: visibility of status | After first paint, still show a failed refresh or 401 as a banner or the login reason. **A** |
| U-04 | high | S | Issues | `web/views/issues.js` | Empty state: heading, sentence, one action | When Needs you is empty, offer Show open and New issue. **A** |
| U-05 | high | S | Floor | `web/views/floor.js` | Nielsen: visibility of status | Put Needs attention on the line (or a lamp), not only a muted count. **A** |
| U-06 | high | S | Login | `web/views/chrome.js` `showLogin` | Nielsen: visibility of status | A 401 while working should say the session ended, not the first-visit token copy. **A** |
| U-07 | high | S | Nav | `web/lib/shortcuts.js` `LINKS`; `chrome.js` | Nav 5–7 items | Keep Flows in the bar; move Factories and Help into More; `g` chords stay. **B** |
| U-08 | medium | S | Settings | `web/views/settings.js` | Expert default view ≤6 groups; ≤8 visible fields | Keep Check, Landing, Agents; fold Appearance, paths, Health/Usage behind details. **B** |
| U-09 | medium | S | Floor | `web/views/floor.js` `readyToShip` | Expert ≤6 groups (at cap) | When there is nothing to ship, drop the panel; keep the one summary line. **C** |
| U-10 | medium | S | Issue | `web/views/timeline.js` | History newest first; detail ≤3 then closed | Show the latest 3 events, rest on open; every event is still recorded. **C** |
| U-11 | medium | S | Issue | `web/views/issue.js` compose | Hint ≤12 words; placeholder is not the label | Visible label; one short hint. Table only. |
| U-12 | medium | S | Floor, Issue | `web/views/floor.js` `runningItem`; `timeline.js` | Nielsen: match the real world | Show stage words (Build, Triage), not the def name, on Running now and History. **D** |
| U-13 | medium | S | Settings, Flows, Schedules, Factories, Resources, Skills | `web/views/chrome.js`; Floor's `oneBanner` | ≤1 banner per screen | Reuse `oneBanner` on every page that calls `banners()`. **A** |
| U-14 | medium | S | Runs | `web/views/runs.js` | Expert first column is the record | Add an Issue column (id or —); 6 columns stay under the cap of 7. **A** |
| U-15 | medium | S | Flows | `web/views/flows.js` drift banner | Toolbar ≤5 visible; 1 primary | Keep mine as primary; put shipped-file buttons under one Compare menu. **C** |
| U-16 | medium | S | Issue | `web/lib/format.js` `STATE`; `issue.js` | Nielsen: consistency | Use the same stage words as the line (Plan, Review, Done), not "Approve scope" / "landed". **D** |
| U-17 | medium | S | Schedules | `web/views/schedules.js` | ≤1 visible row action | Keep More; put Run now inside it. **C** |
| U-18 | medium | S | Floor, Issues | `web/views/floor.js`, `issues.js`; `chrome.js` | Wayfinding; one `h1` per page | Add `h1` Floor / Issues; put the page name in `document.title`. **A** |
| U-19 | medium | S | Palette, Skills import | `web/views/palette.js`, `skills.js` | Placeholder is never the label | Keep `aria-label`; empty or example-only placeholders. Table only. |
| U-20 | medium | S | Keyboard | `web/views/palette.js` `openCheatSheet` | Recognition over recall | List only commands whose `when` is true, as the palette already does. **A** |
| U-21 | low | S | Issues form | `web/views/issues.js` | Hint ≤12 words | Shorten the Message hint. **Not planned.** |
| U-22 | low | S | Floor | `web/views/floor.js` | Expert ≤6 groups (at cap) | Do not add Health back; Settings already has it. Table only. |
| U-23 | low | S | Help | `web/views/help.js` | No marketing copy | Drop the orchestration intro; keep "How this factory decides things." **D** |
| U-24 | low | S | Runs | `web/views/runs.js` | No internal terms | Rename the Def column (Flow, or Step). I-0199 may reword this. **D** |
| U-25 | low | S | Settings | `web/views/settings.js` | No internal terms | Rename "Factory's clone" to a plain phrase (Factory git, or Factory copy). I-0199 may reword this. **D** |
| U-26 | low | S | Run, Flows | `web/views/runs.js`; `flows.js` | No internal terms | Reword "A def has no output of its own" and "the factory's clone". I-0199 may reword this. **D** |
| U-27 | low | S | Help / assistant | `web/views/assistant.js`, `commands.js` | Agent entry on every page | Palette "Ask the factory" and prompt buttons. **Not planned.** |
| U-28 | low | S | Issue | `web/views/issue.js` Reject | Nielsen: error prevention | Confirm Reject. **Not planned.** |
| U-29 | low | S | Issues, Runs, Flows, Floor stats | `issues.js`, `runs.js`, `flows.js`, `stats.js` | WCAG: keyboard tabs | Arrow keys and `aria-controls` on each `role="tablist"`. **E** |
| U-30 | low | S | Floor | `web/views/floor.js` `runningItem` | WCAG: keyboard activation | Space activates the Running now row; keep the inner run link. **E** |
| U-31 | low | S | Floor | `web/views/stats.js` | Expert groups | **Dropped.** Usage \| Run stats \| End to end stats is by design. Restyle is I-0347. |
| U-32 | low | S | Skills | `web/views/skills.js`, `shortcuts.js` | One nav; every page reachable | Add a go-key. **Not planned.** |
| U-33 | low | S | Schedules, Resources, Help | `schedule-form.js`, `resources.js`, `help-content.js` | No internal terms | Reword "scratch clone", "cloning", and Help FAQ "throwaway clone" / "factory's clone". **D** |

## Already planned

Do not file these again. I-0236–I-0240 and I-0183 have landed. Ready or building work that already owns a surface: I-0348 (New issue form stays open), I-0351 (Done and Closed on the line), I-0347 (stats restyle), I-0350 (running-circle pulse). I-0199 (queued) may reword some U-24–U-26 strings.

| Issue | What it covers |
|---|---|
| I-0236 | Priority as a tag menu; Split from / Depends on / Required by on separate lines. |
| I-0237 | Optional suggested risk on the New issue form. |
| I-0238 | Strike through the Esc hint on Cancel when typed text blocks it. |
| I-0239 | Cancel run inside the working-state panel. |
| I-0240 | Tighter Floor Activity rows; link-style Load more. |
| I-0183 | Risk, Confidence and Quality chips with traffic-light colours. |

## Page notes

- **Floor.** Job: what needs you, what is running, what to ship. Line + legend, Needs you, Activity, Running now, Ready to ship, stats = 6 groups (at the expert cap). Activity load-more is I-0240. Empty copy is specific except U-04/U-09.
- **Issues.** Line, New (`n` or +), filters, a date sort (newest first) and a text filter on the tabs row (in the browser, 250 ms debounce), 25-row pages. Default Needs you matches the daily job (U-04 is the empty case). Form open-on-return is I-0348. No `h1` (U-18).
- **Issue.** Decision first, then patch / plan / request, History on the right. Relations and priority chip are I-0236. Pager is U-01. History is U-10.
- **Flows.** List + editor, compile errors under Save, Discard, prompt form with Esc. Drift banner is U-15.
- **Runs.** Table newest first, empty "No runs yet." Missing run is a heading plus Go to Runs. Def column is U-24; missing Issue column is U-14.
- **Schedules.** Table, New, suggestions, confirm on Delete. Row actions are U-17. Form fields are labelled.
- **Factories.** Tree + child form. Empty children is a muted line (U-09 family). Experimental chip is clear.
- **Resources / Skills.** Skills is a second page under Resources (U-32 not planned). Import is read-then-confirm. Empty Resources has Add in the heading, not in the empty state.
- **Settings.** Pause in the header; fields save inline with persistent errors. Too many groups: U-08.
- **Help.** Searchable FAQ; assistant is read-only with cost. Intro is U-23; entry point U-27 not planned.
- **Chrome.** `g` chords underline the tab letter; Search in the top-side; `oneBanner` on Floor/Issues only (U-13). Login is U-06. Palette and `?` cheat-sheet: U-19, U-20.
- **Errors.** `fieldError` stays until edit; `attempt` uses the page banner; toasts are success. Exceptions: missing issue (U-02), swallowed refresh (U-03).
