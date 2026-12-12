---
# An Open Factory Spec scorer (scorers/<slug>/scorer.md, schema 0.1).
# The factory reads the labels and passingScore: the agent answers one
# label, a whole number from 1 to 10, and the lowest label whose score
# reaches passingScore is the minimum a builder's confidence needs to land without you.
# Settings writes passingScore here; a policy.min_confidence in factory.json or
# on this machine can only raise it. The body after the closing fence is
# what the builder reads: one line per label, in the build and rewire prompt.
name: Builder confidence
description: How sure the builder is that its patch does what the plan asks, scored by the builder from 1 to 10.
stages: [build, rewire]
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
  answer: confidence_score
  scale: "1-10"
  gate: policy.min_confidence
---
Pick the one line that fits best.
10: the request is unambiguous, the change is complete, and tests that
cover every changed path prove it.
9: the request is clear and the change complete and tested; one edge you
can name is checked by reading, not by a test.
8: you understood the request and the change works, with one small gap
you can name.
7: you understood the request and the change works, with two or three
small gaps you can name.
6: it works as far as you can tell, but one part is unproven: no test
reaches it, or you could not run it.
5: it works as far as you can tell, but several parts are unproven, or you
made one guess about what is wanted.
4: you had to guess what is wanted on a point that changes the result.
3: the change is only partly done, or rests on more than one guess about
what is wanted.
2: you built something, but not what the plan asks, or it fails its own
tests.
1: you could not build what the plan asks.
Any open assumption about the requirements caps it at 5.
