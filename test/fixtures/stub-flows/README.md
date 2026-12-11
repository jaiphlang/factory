# Stub workflows for the tests

Every test factory runs this set (`factory.jh` and `stub.py`), never the shipped `flows/`. It is written by hand. It exports every def of `contract.json` (the optional `ask` and `doctor`, the internal `validate_landed`, and the schedule defs the tests name) with the same parameters, and each def answers at once from `stub.py`: no check command, no nested `jaiph test`, no network. The one exception to "no prompts" is the `trickle` prompt in `build`, reached only for `DEMO_TRICKLE`, in mock-agent mode (no model is called): the watchdog test needs a build that sits inside a prompt step (a `PROMPT_START` event and a line of output every tenth of a second) to show it leaves a busy agent alone, and a script step cannot write that journal event. `test/stub-flows.test.mjs` fails when its defs or parameters differ from `contract.json` or `flows/factory.jh`, and when a test sets up a factory on the shipped flows. `test/stub-flows.mjs` installs it (`initStubRepository`, `installStubFlows`).

What each def does: triage plans one task (or asks, splits, declines); build appends a line to `FACTORY_DEMO.md` in a scratch clone and writes `changes.patch`; review approves, rejects or is unsure; integrate applies the approved patches with `git am --3way` and bundles the commits (a conflict keeps both sides); save_files commits the files under `.jaiph/`; sync, undo and ship use plain git; capacity reads `FACTORY_USAGE_CMD`; the audits and imports return canned answers.

## Markers that pick another outcome

In the issue title or body (build and review also read the plan and the change requests): `DEMO_DECLINE`, `DEMO_ASK`, `DEMO_FORM`, `DEMO_BAD_FORM`, `DEMO_LOW_SAFETY`, `DEMO_SPLIT`, `DEMO_COMBINE:<id>`, `DEMO_BUILD_FAILED`, `DEMO_BUILD_ASK`, `DEMO_REVIEW_REJECT`, `DEMO_REVIEW_UNSURE`, `DEMO_QUALITY_<n>`, `DEMO_CONFIDENCE_<n>`, `DEMO_GUESS`, `DEMO_BAD_SCORE`, `DEMO_BAD_SCHEMA_TWICE`, `DEMO_REQUIRE:<word>`, `DEMO_FORGET_EARLIER`, `DEMO_FILE_<n>`, `DEMO_OTHER_FILE`, `DEMO_SENSITIVE`, `DEMO_TOUCH_JAIPH`, `DEMO_LARGE`, `DEMO_UI_PANEL`, `DEMO_UI_INTERNAL`, `DEMO_SLOW`, `DEMO_HANG`, `DEMO_TRICKLE`, and `NEEDS_REPAIR` (the repository's check rule: a build repairs it, Integrate fails a patch that carries it unrepaired). In a workflow-edit instruction: `DEMO_FLOW_OUTSIDE`, `DEMO_FLOW_BREAK`, `DEMO_FLOW_UNGRANTED`. In a question to the assistant: `DEMO_ASSISTANT_EMPTY`.

## Assertions that moved

Each assertion below needed the real flows. It now lives in a flow test, or is a check of how the control plane handles the stub's answer.

| Was (e2e) | Now |
| --- | --- |
| pipeline: a build moves its work onto commits that landed while it ran | `flows/lib/git.test.jh`: work built on an older commit is moved onto the newest |
| pipeline: the repair loop shows `run_affected` failing first and passing on retry, and no `run_check` step | `test/build-flow.test.mjs` (fixture `test/fixtures/build-flow/verify.test.jh`, run under `jaiph test` against a stand-in selector): a trusted selection runs its tests, a failing one fails the step that the builder's repair prompt recovers, an untrusted one runs nothing, and the check command never runs; the e2e keeps `patch.check` and the repair line in the patch |
| pipeline: a sync conflict is resolved by an agent | the stub keeps both sides with plain git; the e2e keeps the clone, history and issue-commit assertions. The agent's `recover` prompt is covered by `flows/lib/history.test.jh` |
| scores: an answer outside the schema is asked for again | `flows/build.test.jh` (restate); scores keeps the twice-wrong failure through a stub run that fails with Jaiph's message |
| platform: the build picked Cursor's agent in `agents.jh` (`build_on` in the run summary) | `flows/lib/agents.test.jh`; platform keeps the gate's tiers and readings |
| platform: a build run has a prompt step | the stub's steps are scripts; the test checks that |
| intake: the GitHub and GitLab imports (HTTP calls, write-back, retried note, token never printed, project refused) | the control plane's side (filing with `external`, untrusted waits for a human, reported once) is the new intake test over the API; the flows' parsing and refusal are in `flows/schedules/github_issues.test.jh` and `gitlab_issues.test.jh`. The write-back and file-issue HTTP scripts: `test/import-flows.test.mjs` runs both import flows under `jaiph test` (fixtures in `test/fixtures/import-flows`) against a fake tracker and factory API: list request and token, each issue filed once, the note posted, a failed note retried, `write_back` no only marks, no token in any output |
| improvement audit: the journal digest artifact (redaction, repeated failures, hot spots, untrusted evidence) | `server/factory/improvement-digest.test.mjs`; the e2e keeps findings filed once and the workflow proposal |
| workflows: a patch that breaks the def contract fails in Integrate | `flows/lib/contract.test.jh` |
| workflows: an ungranted env key is rolled back after landing and refused on save | `flows/steps/land.test.jh` |
| workflows: a saved edit that changes a def's parameters is refused | `flows/lib/contract.test.jh` and the save tests in `flows/steps/land.test.jh` |
| workflows: skills and related repositories offered to the builder | the stub reads `skills.json` and the handed-over context note the way the real index does, so the e2e assertions stay; the real prompt carrying them is checked in `test/build-flow.test.mjs` (fixture `prompt.test.jh`: a mock that answers only a prompt with the skill, the related repository and the def contract) |

## Wall time of `npm test`

Measured on the 14 test files that start a factory and cost the most (`pipeline`, `platform`, `workflows`, `intake`, `scores`, `improvement-audit`, `assistant`, `schedules`, `restart`, `worker-down`, `startup-defs`, `merge-batch`, `ship`, `release`), run with one `node --test` command, once each, on the same machine, one after the other:

| | Wall time | Tests |
| --- | --- | --- |
| Before (shipped flows, commit 32c1134) | 489 s | 94 pass |
| After (stub flows, this patch) | 69 s | 89 pass |

That is about 7 times faster, and the stub's builds no longer run real flow steps, so a build agent's tests do not compete with them for CPU. The whole `npm test` was not timed here (the build step may not run it: it takes over ten minutes); the factory's full check in Integrate runs it once, so compare that duration with the previous Integrate run. The five fewer tests are e2e cases that now live in flow tests or in `test/build-flow.test.mjs` and `test/import-flows.test.mjs`.
