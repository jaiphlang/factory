---
name: diataxis
description: Judge whether documentation pages are the right type (tutorial, how-to, reference, explanation) and whether readers lack one. Read-only; produces findings, never edits.
---

# Diátaxis

Documentation serves four different needs. A page that tries to serve two
of them serves neither well. This audit classifies each page and reports
pages that mix types and types that readers need but do not have. It judges
structure, not accuracy: whether a claim matches the code is the job of the
docs-parity skill.

## The four types

| Type | The reader is | The page | Written as |
| --- | --- | --- | --- |
| **Tutorial** | learning, by doing | leads a beginner through one safe, working path to a result | "we" and numbered steps; every step succeeds |
| **How-to guide** | working, with a goal | gives the steps to reach one real-world goal | a goal in the title, steps in order, no detours |
| **Reference** | looking something up | describes the thing as it is: commands, flags, keys, defaults, errors | neutral, complete, structured like the code |
| **Explanation** | trying to understand | gives background, reasons, trade-offs, history | prose that discusses and connects |

## Telling them apart

Ask two questions of each section:

1. Does it serve **action** (do something) or **cognition** (know something)?
2. Does it serve **study** (learning) or **work** (applying)?

Action + study is a tutorial. Action + work is a how-to guide. Cognition +
work is reference. Cognition + study is explanation.

## Common failures

- A how-to padded with explanation: the steps stop for paragraphs of why.
  Link to an explanation page instead.
- A how-to that branches on every option, which is reference in disguise.
- A tutorial that explains the design, offers choices, or can fail halfway.
- Reference that tells a story, gives opinions, or walks through usage.
- Reference that omits defaults, limits or errors because a guide mentions them.
- Explanation that contains the only copy of the steps or the only list of flags.
- A page that is all four types in turn, usually a README grown over time.
- A missing type: a product with reference and no tutorial for a newcomer, or
  with guides and no reference to look things up.

## Method

1. **Classify each page in scope.** Read it and name its main type. List the
   sections that belong to another type.
2. **Check for mixing.** A page is mixed when a section of another type is
   long enough that a reader looking for the main type must skip it. One
   sentence of context or a link is not mixing.
3. **Check coverage.** List what readers of this repository need to do:
   start, accomplish each main task, look things up, and understand the design.
   For each need, find the page of the right type. A need served only by a page
   of the wrong type is a gap.
4. **Run nothing and edit nothing.** Judge by reading.

## What counts as a finding

- A page or section that mixes types in a way that hurts its reader.
- A need with no page of the right type.
- A page whose title or opening promises one type and delivers another.

## What does not

- A short page with one clear type.
- Pages that follow another sensible structure, such as a changelog.
- Files and folders that are not documentation.
- Style or wording preferences.

## Severity

Structure findings are never above **low**. Use **low** when a reader
would probably fail to find what they need, and **info** when the page works
but would be clearer split or linked.

## Writing a finding

Name the page and the sections, state the type of each, and say what is
mixed or missing. Suggest the smallest change: move a section, link to
another page, or add the missing page. Group sections of one page into one
finding.
