---
# An Open Factory Spec scorer (scorers/<slug>/scorer.md, schema 0.1). The
# body after the closing fence is the rubric the reviewer reads; the
# factory interpolates it into the review prompt. The labels are the
# bands of the 1-10 score, each scored at its lower bound / 10. The
# factory's gate is policy.min_quality in Settings, not passingScore;
# passingScore here records the shipped default (7).
name: Review quality
description: How good the reviewer judges the change as a whole, scored by the reviewer from 1 to 10.
stages: [review]
output: classification
labels:
  - value: "9-10"
    score: 0.9
  - value: "7-8"
    score: 0.7
  - value: "5-6"
    score: 0.5
  - value: "3-4"
    score: 0.3
  - value: "1-2"
    score: 0.1
passingScore: 0.7
x-jaiph:
  answer: quality_score
  scale: "1-10"
  gate: policy.min_quality
---
Judge the change as a whole on correctness, tests, fit with the
codebase, docs and scope.
9-10: correct, tested where it matters, fits the codebase, docs
updated, nothing unrelated.
7-8: good, with small gaps a maintainer would accept as they are.
5-6: works, but a maintainer would ask for changes: a missing test,
a doc not updated, an awkward fit.
3-4: real problems: part of the goal missing, weak tests, or
unrelated changes.
1-2: wrong or harmful.
