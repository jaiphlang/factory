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

The rubric in the prompt comes from [the confidence scorer](#the-scorer-files), one line per score: from 10, the request is unambiguous and the change complete and proven by tests that cover every changed path, down to 1, it could not build what the plan asks. **Any open assumption about the requirements caps confidence at 5**, in the workflow and again in the control plane. When the check fails and the builder repairs it, the repair answers with its scores and `key_changes` again, and they replace the build's.

The reviewing agent sees the builder's score after the plan (a `builder_confidence` block) and says whether it agrees.

## Quality, set by the reviewer

`review` answers with `quality_score` (a number, 1-10), `quality_note`, and `confidence_agreement` (`agree` or `disagree` with the builder's confidence, `""` with none), next to its `status`. The rubric, from [the quality scorer](#the-scorer-files), covers correctness, tests, fit with the codebase, docs and scope, one line per score: from 10, correct, tested where it matters, fits, docs updated and nothing unrelated, down to 1, harmful. When the reviewer's quality and the builder's confidence are 3 or more apart, its note says why. **A single blocking defect still means `reject`, whatever the score.**

## The scorer files

Each rubric is a file in the [Open Factory Spec](https://github.com/warpdotdev/open-factory-spec) scorer format, so you can edit it on the Flows page, and other tools can read it:

| File | Read by | Answer field | Shipped passing score | Raised by |
|---|---|---|---|---|
| `.jaiph/factory/scorers/confidence/scorer.md` | build, rewire | `confidence_score` | 0.7 (7 and up) | `policy.min_confidence` |
| `.jaiph/factory/scorers/quality/scorer.md` | review | `quality_score` | 0.7 (7 and up) | `policy.min_quality` |
| `.jaiph/factory/scorers/safety/scorer.md` | triage | each task's `safety` | 0.8 (8 and up) | `policy.min_safety` |

The YAML frontmatter is valid against the spec's scorer schema (0.1): a `name`, the `stages` it scores, `labels`, and a `passingScore`. Factory-specific keys sit under `x-jaiph`, as the spec allows. The factory reads both halves of the file:

- **The labels are the answers.** Each scorer has one label per value from 1 to 10, and the agent answers one of them; anything else is [not scored](#scored-not-scored-and-workflows-that-do-not-score). Each label has a `score` from 0 to 1, higher for a higher value (shipped: the value divided by 10). The body after the frontmatter has one line per label saying what it means, and `common.scorer_rubric` in `flows/lib/common.jh` puts it into the prompt as it is.
- **`passingScore` is the gate.** The lowest label whose `score` reaches it is the minimum that lands without you, so `0.7` means 7 and up. The control plane reads the file in its clone (`server/workspace/scorers.mjs`), so a change takes effect when it lands, with no restart. Settings shows the minimum and saves it into `passingScore`, in the same commit as any other change to the page; 0 passes every label.
- **A policy value can only raise it.** `policy.min_confidence`, `policy.min_quality` or `policy.min_safety` in `factory.json` or on this machine, and a [parent factory](factories.md#the-parent)'s `min_safety`, applies only when it is higher than the file's minimum. A lower one is ignored, and Settings says which applies. `min_safety` 11, every plan and patch waits for you, stays a policy value, because no label can say it. `rebuild_below_quality` never sits above the quality that passes.
- **A file the gate cannot use leaves the policy value.** A missing file, one in the band format of 0.1.0 (labels such as `"9-10"`), or one that breaks a rule above (a label missing or twice, scores that do not rise with the value, no `passingScore`) leaves `policy.min_*` as the gate, as before. `/api/status` has `scorers`, with the file, the passing score and minimum it gave, or why it could not, and Settings shows the reason. A factory adopted before this release gets the new files in the workflow-upgrade issue.

A scorer that is missing, has no frontmatter fences, or has an empty body fails the step, naming the file. Without a rubric the agent would still answer with a score, and that score would mean nothing. The safety scorer holds only the scale. Triage's own rules stay in `flows/triage.jh`: the requester's suggested safety is an untrusted hint, never copied and never a reason to rate higher. Editing the scale cannot drop them. `init` copies all three scorers. A factory adopted before they shipped gets them in the workflow-upgrade issue, together with the flows that read them.

## Scored, not scored, and workflows that do not score

The fields are optional results in [contract.json](../contract.json) (`optional_results`), read in `server/core/scores.mjs`.

- **The field is missing** from a result: the workflows do not score. The issue stores `null` and the other gates decide alone.
- **The field is there but holds no whole number from 1 to 10** (`0`, `11`, `7.5`): **not scored**. It never counts as a pass: the patch waits for a human with a reason such as "the builder's confidence is not scored".
- **An answer that does not match its schema fails the run.** The shipped workflows ask for the scores in the same typed answer as the status, so Jaiph checks that each one is there and is a number. A missing field, a score written as text, or an answer with no JSON fails the step at once (Jaiph does not retry it), and the issue goes to **Needs attention** with the field Jaiph named; Retry runs the stage again.

The issue keeps `confidence` (`score`, `reason`, `note`, `assumptions`) and `quality` (`score`, `note`, `agreement`) in its file in [the ledger](ledger.md). A new build replaces the confidence and clears the quality; a review that scores replaces the quality.

On the issue page the numbers stay as chips; the notes sit in the reviewer's write-up. The merge card reads: the bold one-line reason, the recommendation, a Confidence row and a Quality row (the score coloured like its tag, then the note; the builder's guesses nested under confidence; "not scored" when missing), why it was not merged automatically, then the summary and review notes under Patch details. The Patch panel uses the same rows. There is no separate Scores panel.

## What the scores decide

The thresholds are the lowest passing confidence and quality, from [the scorer files](#the-scorer-files) (7 each as shipped), and `policy.rebuild_below_quality` (default 5), all on the Settings page under Landing without you ([Configuration](configuration.md)). Below, `min_confidence` and `min_quality` mean those minimums.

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
