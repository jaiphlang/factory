---
# An Open Factory Spec scorer (scorers/<slug>/scorer.md, schema 0.1). The
# body after the closing fence is the rubric the builder reads; the
# factory interpolates it into the build and rewire prompts. The labels
# are the bands of the 1-10 score, each scored at its lower bound / 10.
# The factory's gate is policy.min_confidence in Settings, not
# passingScore; passingScore here records the shipped default (7).
name: Builder confidence
description: How sure the builder is that its patch does what the plan asks, scored by the builder from 1 to 10.
stages: [build, rewire]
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
  answer: confidence_score
  scale: "1-10"
  gate: policy.min_confidence
---
9-10: the request is unambiguous, and the change is complete and proven
by tests that cover it.
7-8: you understood the request and the change works, with a small gap
you can name.
5-6: it works as far as you can tell, but part of it is unproven, or you
made a guess.
3-4: you had to guess what is wanted, or the change is only partly done.
1-2: you could not build what the plan asks.
Any open assumption about the requirements caps it at 5.
