# Confidence and quality scores

**Summary.** Besides the safety triage rates, every patch gets two scores from 1 to 10, each with a short note: the builder's **confidence** and the reviewer's **quality**. The control plane uses them to decide who acts next: the patch merges by itself, waits for a human, goes back to build, or asks the requester. A score can only add a reason to wait; it never lets a patch past another gate. This page is the owner of the scores, their rubrics, and what they decide; the other gates are in [the pipeline](gates.md#when-a-patch-lands-without-you).

## Confidence, set by the builder

`build` and `rewire` answer with a typed result (`prompt … returns` in `flows/build.jh` and `flows/rewire.jh`), and the stage result carries these fields as the agent gave them:

| Field | Meaning |
|---|---|
| `confidence_score` | a number, 1-10: is the builder sure it understood the request, and that the change works? |
| `confidence_reason` | what the doubt is mostly about: `requirements` (what is wanted), `implementation` (whether it works), or `none` |
| `confidence_note` | one to three sentences saying why; the first line is what a human reads in a list |
| `assumptions` | what the builder had to guess about the requirements, an array of `{text}` |

The rubric in the prompt comes from [the confidence scorer](#the-scorer-files): 9-10 the request is unambiguous and the change complete and proven by tests that cover it; 7-8 understood, works, with a small gap the builder can name; 5-6 works as far as it can tell, but part is unproven or guessed; 3-4 it had to guess what is wanted, or the change is only partly done; 1-2 it could not build what the plan asks. **Any open assumption about the requirements caps confidence at 5**, in the workflow and again in the control plane. When the check fails and the builder repairs it, the repair answers with its scores and `key_changes` again, and they replace the build's.

The reviewing agent sees the builder's score after the plan (a `builder_confidence` block) and says whether it agrees.

## Quality, set by the reviewer

`review` answers with `quality_score` (a number, 1-10), `quality_note`, and `confidence_agreement` (`agree` or `disagree` with the builder's confidence, `""` with none), next to its `status`. The rubric, from [the quality scorer](#the-scorer-files), covers correctness, tests, fit with the codebase, docs and scope: 9-10 correct, tested where it matters, fits, docs updated, nothing unrelated; 7-8 small gaps a maintainer would accept; 5-6 a maintainer would ask for changes; 3-4 real problems (part of the goal missing, weak tests, unrelated changes); 1-2 wrong or harmful. When the reviewer's quality and the builder's confidence are 3 or more apart, its note says why. **A single blocking defect still means `reject`, whatever the score.**

## The scorer files

Each rubric is a file in the [Open Factory Spec](https://github.com/warpdotdev/open-factory-spec) scorer format, so you can edit it on the Flows page, and other tools can read it:

| File | Read by | Answer field | Gate |
|---|---|---|---|
| `.jaiph/factory/scorers/confidence/scorer.md` | build, rewire | `confidence_score` | `policy.min_confidence` |
| `.jaiph/factory/scorers/quality/scorer.md` | review | `quality_score` | `policy.min_quality` |
| `.jaiph/factory/scorers/safety/scorer.md` | triage | each task's `safety` | `policy.min_safety` |

The YAML frontmatter is valid against the spec's scorer schema (0.1): a `name`, the `stages` it scores, `labels`, and a `passingScore`. Confidence and quality have five labels, one per band of the 1-10 score, each scored at its lower bound divided by 10 (`9-10` is `0.9`), passing at `0.7`. Safety has one label per value, scored at the value divided by 10, passing at `0.8`, because its default minimum of 8 falls inside a band. The factory reads only the body after the frontmatter: `common.scorer_rubric` in `flows/lib/common.jh` puts it into the prompt as it is. Change the bands there, and the next build or review uses them. The gate stays the Settings value in the last column. `passingScore` records the shipped default (7, or 8 for safety), and the factory does not read it. Keep both in step if other tools read the file. Factory-specific keys sit under `x-jaiph`, as the spec allows.

A scorer that is missing, has no frontmatter fences, or has an empty body fails the step, naming the file. Without a rubric the agent would still answer with a score, and that score would mean nothing. The safety scorer holds only the scale. Triage's own rules stay in `flows/triage.jh`: the requester's suggested safety is an untrusted hint, never copied and never a reason to rate higher. Editing the scale cannot drop them. `init` copies all three scorers. A factory adopted before they shipped gets them in the workflow-upgrade issue, together with the flows that read them.

## Scored, not scored, and workflows that do not score

The fields are optional results in [contract.json](../contract.json) (`optional_results`), read in `server/core/scores.mjs`.

- **The field is missing** from a result: the workflows do not score. The issue stores `null` and the other gates decide alone.
- **The field is there but holds no whole number from 1 to 10** (`0`, `11`, `7.5`): **not scored**. It never counts as a pass: the patch waits for a human with a reason such as "the builder's confidence is not scored".
- **An answer that does not match its schema fails the run.** The shipped workflows ask for the scores in the same typed answer as the status, so Jaiph checks that each one is there and is a number. A missing field, a score written as text, or an answer with no JSON fails the step at once (Jaiph does not retry it), and the issue goes to **Needs attention** with the field Jaiph named; Retry runs the stage again.

The issue keeps `confidence` (`score`, `reason`, `note`, `assumptions`) and `quality` (`score`, `note`, `agreement`) in its file in [the ledger](ledger.md). A new build replaces the confidence and clears the quality; a review that scores replaces the quality.

On the issue page the numbers stay as chips; the notes sit in the reviewer's write-up. The merge card reads: the bold one-line reason, the recommendation, a Confidence row and a Quality row (the score coloured like its tag, then the note; the builder's guesses nested under confidence; "not scored" when missing), why it was not merged automatically, then the summary and review notes under Patch details. The Patch panel uses the same rows. There is no separate Scores panel.

## What the scores decide

The thresholds are `policy.min_confidence` (default 7), `policy.min_quality` (default 7) and `policy.rebuild_below_quality` (default 5), on the Settings page under Landing without you ([Configuration](configuration.md)).

```mermaid
flowchart TD
  B[Build: confidence] -->|reason requirements, confidence below min_confidence| N[needs_info: the assumptions are the question]
  B --> R[Review: quality]
  R -->|reject, or quality below rebuild_below_quality| B
  R -->|unsure, or below min_confidence or min_quality| H[waits for you]
  R -->|approve, and every gate passes| M[merges by itself]
```

- **A guess about the requirements asks first.** When the build's `confidence_reason` is `requirements` and its confidence is below `min_confidence`, the issue goes to **needs_info** right after the build, before any review: a review would only be spent on a patch built on a guess. The question lists the builder's assumptions. Your answer sends the issue to triage, and the next build starts from its plan. Workflow edits are never asked about: they always wait for a human.
- **While it waits for your answer, the issue holds its patch.** Triage does not fold another request into it, it cannot be delegated to a child factory, and a tick-error issue in that state is not closed as unstarted (`holdsPatch` in `server/factory/intake.mjs`). Answer it, add a note, or reject it.
- **Low quality builds again.** Below `rebuild_below_quality` the patch goes back to build with the reviewer's note and notes, like a rejected patch, up to `policy.max_review_fixes` rounds shared with rejections; then it waits for you.
- **Unsure waits for you.** A reviewer that cannot tell, or thinks the plan itself is wrong, answers `unsure`: the patch waits for you in Review with its notes. A note sends the issue back to triage.
- **Below a minimum waits for you.** Confidence below `min_confidence` or quality below `min_quality` adds one reason each to the list on the issue, in plain words: "quality 6 is below your minimum of 7: No test for the empty case." (the first line of the note).
- **Scores never bypass a gate.** Safety, the line limit, sensitive paths, untrusted input, the check command and `auto_land` are checked as before (`server/factory/gates.mjs`); high scores remove none of their reasons. The routing is in `server/factory/verdicts.mjs`.

## Calibration

Landed and rejected issues keep the confidence, quality and safety they closed with. Settings, under Landing without you, shows a table per score band for both scores, such as "issues scored 8: 2 of 14 needed changes". Each band counts three outcomes: a human requested changes, the check failed, or the issue was reverted later.

Issues without scores (older files, or a missing 1-10) are listed apart, not mixed into a band. A gap of 4 or more (confidence minus quality) is flagged on the issue and in the table: the builder was sure and the reviewer was not. Tune `min_confidence`, `min_quality` and `rebuild_below_quality` from the table. It is computed from the issue files (`server/core/calibration.mjs`); nothing extra is stored.
