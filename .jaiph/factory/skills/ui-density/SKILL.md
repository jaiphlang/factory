---
name: ui-density
description: What a web-app screen shows by default and what it hides, with caps on groups, buttons, text, errors and help. Use when you add or change a screen, component, message or help text, or review a patch that does.
---

# UI density

**Prime directive.** Density is a budget, not a target. Every number here caps the default view; fewer is better, and empty space is never a reason to add content. Caps apply to chrome (buttons, banners, helper text, decoration), not to the user's own data (table rows, documents, chat history).

**Two kinds of number.** An unmarked number comes from a design system, a standard or research: treat it as a limit. A number marked † is a default chosen by judgement: you may exceed it, but say why in one line in your summary or patch description ("4 KPI tiles + 3 charts: the on-call view must fit one screen"). Where the numbers come from is in [EVIDENCE.md](EVIDENCE.md); read it only when you need to justify or question one.

## Read first

1. **Pick the audience profile.** Look for a line `UI audience: expert` or `UI audience: general` in the repository's AGENT.md, CLAUDE.md or README. Without one, judge from the product and name the profile you assumed in your summary.
   - *general* (default): mixed-experience users, occasional visits. Use the caps as written.
   - *expert*: a tool trained people use daily (developer tools, operations consoles, admin back offices). Changes: record IDs, states and timestamps may stay visible when people refer to records by them; up to 6 groups† in the default view; up to 8 KPI tiles†; compact table rows. Everything about buttons, errors, help and accessibility stays the same.
2. **Open the topic file that matches the screen**, next to this file, before you design it:
   - [tables.md](tables.md): any table or dense list.
   - [charts.md](charts.md): any chart, KPI tile or sparkline.
   - [navigation.md](navigation.md): sidebars, top bars, menus.
   - [boards.md](boards.md): task boards, progress, steppers, loading.
   - [history.md](history.md): activity feeds, audit logs, timelines.
   - [agent-ui.md](agent-ui.md): an AI chat or agent panel.
   - [mobile.md](mobile.md): any screen that must work under 600 px.

## Definitions

- **Default view**: the first 720 px of height at 1280–1920 px width, before any scroll, click or hover.
- **Group**: one visually distinct container (card, panel, table, chart, board, form chunk, accordion stack). A KPI strip counts as 1. Nav, page header and chat panel are chrome, not groups.
- **Level**: one step of any hierarchy (navigation, containment, disclosure). At most 2 levels anywhere.
- **Prose**: descriptions, intros, empty-state sentences, inline help, non-error banner text. Labels, headings, hints, error messages and tooltips are not prose.

## Before adding any element

1. State the screen's one job and the user's top 1–3 questions. If you cannot, stop and ask.
2. Classify the element: P0 needed to do the job; P1 needed on most visits; P2 needed sometimes; P3 rare.
3. P0: visible and prominent. P1: visible, low emphasis. P2: one click away (menu, drawer, expander, tab). P3: another page, a tooltip, or delete it.
4. Keep it only if all are true: needed to act or decide now; not already on this screen; the screen is worse without it. If no user decision depends on it, it is P3.
5. When a cap is full, adding something means removing or demoting something else.

## Layout and spacing

- One archetype per screen: single column (forms, detail), list + detail, or dashboard grid. Panes: at most 2 below 1600 px, 3 at 1600 px and up (nav not counted); each pane ≥ 400 px† at 1280.
- 12-column grid, 24 px margins, 24 px† gutters; content max-width 1584 px†; prose and forms ≤ 1040 px† wide, 45–75 characters per line (`max-width: 65ch`).
- Spacing only from 4/8/12/16/24/32/48/64 px. Inside a group 4–16 px; between groups 24–48 px and at least 2×† the inside gap. A heading sits closer to its content than to the group above.
- At most 3 text sizes + 1 caption size†, 2 large elements, 2 font weights†, 3 contrast levels, 2 primary + 2 secondary colors. Red and amber only for errors and warnings. The P0 element still stands out under a 10 px blur.
- One left edge per column; P0 at top left; headings front-loaded. At most 2 sticky regions† (header ≤ 64 px†, plus one action bar or footer); banners and toasts never stack as sticky layers.
- At most 4 groups† in the default view (6† in the expert profile); the rest below, in a tab, or on another screen.
- A group has 1 heading (≤ 5 words†) and ≤ 5 visible items†; the rest behind "Show more". A card has 1 subject: headline, ≤ 1 supporting line, ≤ 1 visible action; ≤ 4 cards per row†; no cards in cards; skip the card when spacing and a heading are enough.
- Tabs: ≤ 5 visible, one row, labels 1–2 words†, views of the same thing (distinct pages belong in navigation), never tabs in tabs, never split data the user must compare. Accordions: ≤ 6 sections†, one open; never hide a required field or an error in a closed one.

## Actions

- 1 filled primary button per page, and per dialog, drawer or approval card†. Cards, panels and rows use secondary or text buttons. Page header: 1 primary + ≤ 3 secondary, the rest under "More". Labels 1–3 words, verb first.
- Toolbars: ≤ 5 visible controls† in ≤ 3 groups, the rest in overflow. A row or card shows ≤ 1 action†; others in a menu, or on hover and keyboard focus. No disabled buttons to explain a state.

## Text and forms

- Prose in the default view ≤ 100 words†. Page title ≤ 6 words†, section heading ≤ 5†, paragraph ≤ 3 sentences†. No filler, marketing copy or greetings; rename a control instead of explaining it.
- Forms: one column; ≤ 4 fields per chunk†, ≤ 8 visible per form or step†; optional fields behind an expander. Hidden by default: created/updated metadata, advanced filters, rare settings, long help; record IDs too, except in the expert profile.

## Errors

- Use the least disruptive channel that works: under the field → inline near the area → banner (system-wide, persistent) → toast (success and info only) → modal (blocking or destructive only). Per screen: ≤ 1 banner, ≤ 1 modal, ≤ 1 visible toast (queue the rest).
- **Never show an error only in a toast or anything that disappears on its own.** Toasts without an action close after 5–10 s†; with an action they stay. Mirror results inline ("Saved").
- On a failed form submit: a summary at the top ("There is a problem", takes focus, one link per failing field, same wording as inline) and a message under each field. Never clear what the user typed.
- A message says what happened and how to fix it: field error ≤ 1 line (~80 characters†); banner or inline ≤ 2 lines; toast ≤ 2 lines† (never more than 3). Name the field and the rule. Do not use: invalid, illegal, forbidden, incorrect, "you forgot", please, sorry, oops, humor, "An error occurred", "This field is required". No codes or stack traces in the message; a support ID goes in a collapsed "Details".
- Timing†: show constraints up front as hints; format errors on blur; empty-required errors on submit; never on focus, the first keystroke, page load or an untouched field. Clear an error once it is fixed.
- An error has an icon, text and a border, never color alone. Link it to its field (`aria-describedby`, `aria-invalid`) and announce it from a live region that exists at load (`role="alert"` for submit errors only, `role="status"` otherwise).
- Problems the user cannot fix (permission, 404, 5xx, offline) get a full-area state: 1 heading, 1 sentence of cause, 1 primary action (Retry or Go back)†. Keep the user's draft.

## Help text

- Every field has a visible label above it. A placeholder is never the label, a hint or an instruction. Rules the user must follow (format, limits) are always visible, never only in a tooltip.
- Hint: one short sentence, ≤ 12 words†, no full stop, no links; most fields need none. Inline help ≤ 2 sentences (~40 words†), counted as prose; longer goes behind one "Learn more" link.
- Tooltips: non-essential only, ≤ 2 sentences (~150 characters†); icon-button tooltips 1–2 words. No links or buttons inside, also shown on keyboard focus, never an error, never the label again. ≤ 3 info icons† per screen.
- No tours or modals that start by themselves. A tour is ≤ 3 steps†, ≤ 2 lines† each, one coach mark at a time.
- Empty state: 1 heading (≤ 5 words†), 1 sentence (≤ 20 words†), ≤ 1 primary action; none for success or a search with no match (offer "Clear filters"). Show it only once loading has finished.

## Accessibility floor

Making a screen denser never breaks these (WCAG 2.2 AA):

- Pointer targets at least 24 × 24 px, or spaced so a 24 px circle around each touches no other.
- Text contrast at least 4.5:1 (3:1 for large text); borders and icons that carry meaning at least 3:1.
- Keyboard focus is always visible and never hidden behind a sticky header or footer.
- Every cap and contrast ratio holds in both light and dark themes.

## Check before you finish

You may not be able to see the page. Count from the markup and styles you wrote: primary buttons, visible actions, groups, charts and series, nav items, words of prose, text sizes, sticky regions, and messages (errors, help, toasts). If a browser is available, also look at the page at 1280 × 720 and at 390 px wide.

Any cap exceeded: demote or remove, or give the one-line reason for a †. Then answer: what is the one thing the user does here, and is it the most prominent thing?

**When reviewing someone else's patch,** run the same count on the screens it changes. Report each unmarked cap it exceeds, and each † it exceeds without a stated reason.
