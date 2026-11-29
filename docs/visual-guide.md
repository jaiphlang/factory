# Visual guide

**Summary.** The colour policy of the factory UI: uchu is the only colour source, each phase has its own hue, risk and priority run to uchu red, neutral tags are grey, notices are coloured by severity only, and any other colour needs an explicit request.

## Source

Every colour in `web/styles.css` is from the [uchu](https://uchu.style/) palette. The stylesheet defines it once, as `--uchu-<hue>-<1..9>` variables in OKLCH, copied exactly from uchu.style: gray, red, pink, purple, blue, green, yellow, orange and yin. Everything else, light and dark theme tokens included, is one of these variables or a `color-mix` of them. No hex, `rgb()` or other OKLCH literal appears outside those definitions; a test scans the stylesheet for them. Do not type approximated values. The one exception is the Appearance defaults on Settings, which a colour input needs as hex: they are the converted uchu gradient ([Appearance](appearance.md)).

A colour that is not uchu needs an explicit request from the owner.

## Phases

Each phase has one hue, used for its tag and for its circle on the Floor.

| Phase | Hue |
| --- | --- |
| Triage | pink |
| Plan | violet (uchu purple) |
| Build | blue |
| Review | yellow |
| Integrate | orange |
| Done | green |

- **Tags.** The lowercase phase word (`build`, `review`) takes its phase hue in Running now and on the issue page. A question waiting for an answer shows the `triage` tag, not a separate chip.
- **Circles.** A circle takes its phase hue while it holds issues. An empty circle keeps the default grey. Done is green even when empty. New and Closed keep their own look.
- **Other tags.** Tags in Running now that are not a phase (such as `sync`) are grey.
- **State chips.** Other state chips keep their semantic tones: running blue, done green, attention red, your turn orange.

## Red scale

Risk and priority are a scale from 1 to 10. Step 1 is the plain grey chip, steps 2 to 5 darken the text and border, steps 6 to 9 move toward red, and step 10 is the uchu red. The Needs attention tag is the same red.

## Notices

Every notice is one plain line of text, built by `notice(severity, …)` in `web/lib/dom.js`: no background, border or box, a small dot before the text, and actions as link buttons at the end of the line. Its colour is its severity and never a phase colour:

| Severity | Colour | Use |
| --- | --- | --- |
| `error` | uchu red | Something stops work: worker down or on shipped workflows, a sync that stopped, the last error, missing workflows, a failed refresh |
| `warning` | uchu yellow | Work waits or needs a look: paused, setup, capacity, budget, no token, agent worker refresh |
| `info` | muted text | Everything else: the release, the watchdog, loose overrides, the worker image |

On the Floor the notices sit directly above Needs you, in the same column. Other pages show them at the top. The Floor's idle line is a notice too; it is hidden when a worker, pause or budget notice already says the same.

## Diffs

Diffs keep standard diff colours: the `--diff-*` tokens (green, red, blue, amber, purple, faint and surface) in `web/styles.css` hold fixed values for the light and dark themes and are used only under `.diff-body`. This is the single exception to uchu-only; every other colour stays uchu.

## Grey

Tags that carry no meaning of their own (kind, agent, source, other runs) are grey.
