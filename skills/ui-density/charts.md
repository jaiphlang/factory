# Charts and KPIs

Part of the [ui-density](SKILL.md) skill. Numbers marked † are defaults; exceed one only with a stated reason.

- **A number before a chart.** If the user needs one value (± a change), show a KPI tile: the number, a one-word label and a comparison. Use a chart only when shape, trend or comparison matters. One chart answers one question.
- **How many:** ≤ 3 charts† in the default view of a dashboard (they count toward the group cap: 1 KPI strip + ≤ 3 charts or tables), ≤ 2† on any other screen. KPI tiles: ≤ 6† in one row (8† in the expert profile), each ≥ 160 px†, never wrapping. Sparklines: ≤ 1† per tile or table row, with no axes, legend or gridlines.
- **Types:** bars compare categories (sorted, zero baseline); lines show trends over time. No 3D, gauges, radar, dual axes, shadows or gradients.
- **Series:** ≤ 4 lines per line chart; ≤ 4 series in clustered or stacked bars; ≤ 7 bars† in a simple bar chart (top N + "Other"). More than that: small multiples or a table.
- **Pie and donut:** avoid. If used: ≤ 5 slices (never more than 6), the parts make a whole, one slice dominates, sorted from 12 o'clock, labelled directly. Otherwise use bars.
- **Color:** one color by default, grey for data not in focus; ≤ 5–6 categorical colors (the rest go to "Other"); color is never the only encoding. No legend for ≤ 4 series: label them directly. If a legend is unavoidable, ≤ 6 entries†.
- **Ink:** ≤ 2 annotations† per chart; ≤ 4 light gridlines†, none when bars carry data labels.
- **Title:** the takeaway, or the metric and unit, in ≤ 10 words† ("Signups up 18% vs last month"). Never "Chart 1".
