# Tables and dense lists

Part of the [ui-density](SKILL.md) skill. Numbers marked † are defaults; exceed one only with a stated reason.

The caps in SKILL.md do not limit the rows of a table: rows are the user's data. These rules keep the table itself readable.

- **Columns:** ≤ 7 visible† by default; the rest behind a column picker. Hide a column rather than shrink or wrap it.
- **First column:** what the user recognizes the record by (its name, title, or ID in the expert profile). It never truncates to nothing; truncate with an ellipsis and show the full text on hover and focus.
- **Alignment:** text left, numbers right in tabular figures (`font-variant-numeric: tabular-nums`), units in the header rather than every cell. Headers align with their column's content.
- **Row height:** 40–48 px† by default; 32 px† compact; 28–32 px† in the expert profile. Pointer targets in a row still meet the 24 px floor.
- **Separation:** one of row dividers or zebra striping, not both.
- **Row actions:** ≤ 1 visible† per row; the rest in a row menu, or shown on hover and keyboard focus.
- **Sorting and filtering:** mark the sorted column and direction; ≤ 4 visible filters†, the rest under "More filters"; show active filters as removable chips with one "Clear filters".
- **Volume:** 25 rows† per page, or "Load more". Say how many rows there are in total when you know.
- **States:** one loading indicator for the table, not per row; the empty state from SKILL.md only after loading has finished; a failed load is an inline error in the table area, with Retry.
- **Sticky:** the header row may stick inside the table's own scroll area; that does not count toward the page's 2 sticky regions.
