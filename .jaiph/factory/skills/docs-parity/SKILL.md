---
name: docs-parity
description: Find where a repository's documentation disagrees with its source code. Read-only; produces findings, never edits.
---

# Docs parity

Documentation drifts one small change at a time. This audit finds the drift
while it is still cheap to fix. The source code is the truth. The
documentation is the claim being checked.

## Method

1. **List the claims.** Read the documentation in scope. Collect every
   statement a reader could act on: commands, flags, defaults, environment
   variables, configuration keys, file paths, exit codes, error codes, limits,
   and each code example.
2. **Find the owner in code.** For each claim, find the code that decides it:
   the argument parser, the constant, the config schema, the error table. A
   test is supporting evidence, not the owner.
3. **Compare.** A claim is one of:
   - *correct*: the code agrees.
   - *wrong*: the code does something else. This is a finding.
   - *stale*: the thing it describes no longer exists. This is a finding.
   - *unverifiable*: you could not find the owner. Say so; do not guess.
4. **Look the other way.** List the user-facing surface in code (commands,
   flags, environment variables, config keys, exported entry points) and check
   each one is documented somewhere. Undocumented user-facing behaviour is a
   finding. Internal helpers are not.
5. **Run nothing.** Judge examples by reading the code they exercise. Do not
   execute builds, tests, or the examples themselves.

## What counts as a finding

- The documented name, default, type, or behaviour differs from the code.
- An example cannot work as written (removed flag, renamed command, wrong path).
- A documented feature was removed, or a shipped feature has no documentation.
- Two documentation pages state the same fact differently. Report it once and
  name the page that should own the fact.

## What does not

- Wording, tone, or structure you would have chosen differently.
- Missing documentation for internal code.
- Anything you did not verify against the source.

## Severity

- **high**: following the documentation causes data loss, a security mistake,
  or a broken install.
- **medium**: a documented command, flag, or example fails or behaves
  differently.
- **low**: a default, name, or description is inaccurate but the reader still
  succeeds.
- **info**: undocumented but harmless behaviour.

## Writing a finding

Quote the documentation (file and line) and cite the code that contradicts it
(file and line). State the smallest edit that makes the page true. Group
several wrong lines about one fact on one page into one finding.
