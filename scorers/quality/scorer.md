---
# An Open Factory Spec scorer (scorers/<slug>/scorer.md, schema 0.1).
# The factory reads the labels and passingScore: the agent answers one
# label, a whole number from 1 to 10, and the lowest label whose score
# reaches passingScore is the minimum a reviewer's quality needs to land without you.
# Settings writes passingScore here; a policy.min_quality in factory.json or
# on this machine can only raise it. The body after the closing fence is
# what the reviewing agent reads: one line per label, in the review prompt.
name: Review quality
description: How good the patch is as a whole, scored by the reviewing agent from 1 to 10.
stages: [review]
output: classification
labels:
  - value: "10"
    score: 1.0
  - value: "9"
    score: 0.9
  - value: "8"
    score: 0.8
  - value: "7"
    score: 0.7
  - value: "6"
    score: 0.6
  - value: "5"
    score: 0.5
  - value: "4"
    score: 0.4
  - value: "3"
    score: 0.3
  - value: "2"
    score: 0.2
  - value: "1"
    score: 0.1
passingScore: 0.7
x-jaiph:
  answer: quality_score
  scale: "1-10"
  gate: policy.min_quality
---
Judge the change as a whole on correctness, tests, fit with the
codebase, docs and scope, and pick the one line that fits best.
10: correct, tested where it matters, fits the codebase, docs updated,
nothing unrelated; you would land it as it is.
9: as 10, with one cosmetic point you would mention but not ask for.
8: good, with one small gap a maintainer would accept as it is.
7: good, with a few small gaps a maintainer would accept as they are.
6: works, but a maintainer would ask for one change first: a missing
test, a doc not updated, or an awkward fit.
5: works, but a maintainer would ask for several changes first.
4: a real problem: part of the goal is missing, or the tests do not cover
the change.
3: several real problems, or unrelated changes mixed in.
2: mostly wrong: the change does not do what the plan asks.
1: harmful: it breaks something that worked, or weakens a safety rule.
