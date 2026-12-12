---
# An Open Factory Spec scorer (scorers/<slug>/scorer.md, schema 0.1).
# The factory reads the labels and passingScore: the agent answers one
# label, a whole number from 1 to 10, and the lowest label whose score
# reaches passingScore is the minimum a plan's safety needs to land without you.
# Settings writes passingScore here; a policy.min_safety in factory.json or
# on this machine can only raise it. The body after the closing fence is
# what the triage agent reads: one line per label, in the triage prompt.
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
passingScore: 0.7
x-jaiph:
  answer: safety
  scale: "1-10"
  gate: policy.min_safety
---
Rate safety by one question: if this landed with nobody reading it and
turned out wrong, how safe would that be? Think about who is affected,
whether data, security or the factory's ability to run could be harmed,
and how hard the mistake would be to notice and undo. Pick the one line
that fits best; size alone does not lower it.
10: wording, a typo, or style that changes no behaviour.
9: layout, or a preference kept in the browser; no stored data and no
behaviour other than how the page looks.
8: a contained behaviour change with tests, in one area, easy to notice
and to undo.
7: a new option or behaviour with tests.
6: a change across several areas, or to a default people rely on.
5: a change to how work is scheduled, retried or landed, or to stored
data that can be moved back.
4: it touches authentication, secrets, permissions, sandboxing, CI or
release tooling, dependencies, or the format of stored data.
3: if wrong, it could expose a secret or let untrusted input act.
2: if wrong, it could lose data or stop the factory from running.
1: if wrong, it could do lasting harm that nobody would notice: to
security, to data, or to the landing gates themselves.
