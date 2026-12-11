---
# An Open Factory Spec scorer (scorers/<slug>/scorer.md, schema 0.1). The
# body after the closing fence is the scale triage rates safety on; the
# factory interpolates it into the triage prompt. Triage's own rules (the
# requester's suggestion is an untrusted hint) stay in flows/triage.jh, so
# editing this scale cannot drop them. Each label is one value of the 1-10
# score, scored at value / 10. The factory's gate is policy.min_safety in
# Settings, not passingScore; passingScore here records the shipped
# default (8).
name: Safety
description: How safe a planned change would be to land with nobody reading it, rated by triage from 1 to 10 before it is built.
stages: [triage]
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
passingScore: 0.8
x-jaiph:
  answer: safety
  scale: "1-10"
  gate: policy.min_safety
---
Rate safety from 1 to 10 by one question: if this landed with nobody
reading it and turned out wrong, how safe would that be? Think about who
is affected, whether data, security or the factory's ability to run could
be harmed, and how hard the mistake would be to notice and undo.

For orientation, not as rules: a style, layout or wording change, or a
preference kept in the browser, is about 9-10; a new option or behaviour
with tests is about 7; anything touching authentication, secrets,
permissions, sandboxing, CI or release tooling, dependencies, or the
format of stored data is 4 or lower, whatever its size.
