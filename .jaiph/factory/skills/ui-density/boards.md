# Task boards, progress and waiting

Part of the [ui-density](SKILL.md) skill. Numbers marked † are defaults; exceed one only with a stated reason.

- **Board or list:** a board only when the flow between states is the job; a list or table when people sort or filter by attributes.
- **Columns:** 3–5 (never more than 6†), all visible at 1280 px without horizontal scroll, each ≥ 220 px†. Map extra states into existing columns. ≤ 6 workflow states†; Done and Canceled share the right-most column.
- **Column header:** name and count (plus "n/limit" when a WIP limit is set) and ≤ 1 add button†. WIP limits only on active and review columns, never on Backlog or Done; highlight a column over its limit; never raise a limit automatically.
- **Card:** a title (≤ 2 lines†), ≤ 3 chips, 1 assignee avatar. No description, comments, subtasks or attachments on the card. Swimlanes off by default, ≤ 1 grouping dimension†.
- **Detail:** a side panel, not a new page. Order: title, state, ≤ 5 key fields†, description; subtasks, comments and history in closed sections or ≤ 5 tabs.
- **Waiting:** under 1 s, no indicator; 1–10 s, an indeterminate indicator on the affected element; over 10 s, a determinate one ("n of N" or %), an estimate when known, and Cancel. One indicator per group of loads, never one per row or button.
- **Progress of work:** one "n of N done" bar per project or card; % only when computed from countable items. Steppers: 3–5 steps, labels 1–2 words, linear flows only.
