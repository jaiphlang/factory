# History, activity feeds and audit logs

Part of the [ui-density](SKILL.md) skill. Numbers marked † are defaults; exceed one only with a stated reason.

- **Shape:** the history of one record is a vertical feed, newest first, grouped by day under date dividers. An organization-wide audit log is a table (actor, action, object, time, result) with filters and export, append-only, with no edit or delete.
- **Event line:** actor + verb + object (+ "old → new" for a changed field), ≤ 1 line (~100 characters†); details in an expander. Collapse ≥ 3† events of the same type by the same actor within 5 minutes† into one counted row that expands.
- **Volume:** the latest 10† events in a feed, 25† rows in a table, then "Load more" or pages. On a detail screen history sits in a tab or closed section showing ≤ 3† events.
- **Timestamps:** in a feed, relative up to 7 days† ("5 minutes ago"), then the date; the absolute time with UTC offset on hover and keyboard focus. An audit table always shows absolute time with UTC offset.
- **Filters:** actor, event type, object, date range; ≤ 4 visible†, the rest under "More filters". Hidden by default: system and automated events (behind a toggle), raw payloads, IDs, IPs, user agents.
