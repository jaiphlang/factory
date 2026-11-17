# Agent and AI interfaces

Part of the [ui-density](SKILL.md) skill. Numbers marked † are defaults; exceed one only with a stated reason.

- **Entry point:** one, reachable from every page. A right panel 360–480 px† wide (≤ 1/3 of the viewport), resizable and maximizable. Below 1600 px it opens as a dismissible overlay†; from 1600 px it may dock, leaving the content ≥ 720 px†.
- **Opening:** ≤ 3 lines†: what it can do and which page context it sees. 3–5 suggested prompts as buttons, refreshed after each answer; drop prompts the user ignored.
- **Replies:** the answer first, ≤ 120 words† by default, details in expanders. Do not scroll to the end of a long reply; keep the top of the new message in view.
- **Working:** one status line (current step, "step n of N"). Tool calls and reasoning in a block closed by default; step states: queued, running, waiting for approval, error, retried, done.
- **Plans:** a multi-step or costly task shows its plan first: ≤ 7† skimmable, editable steps. Execution matches the plan, and any deviation is shown.
- **Approval:** before irreversible or external actions (send, delete, pay, publish, change permissions, bulk edits), a card names the action, its target and the data affected, with Approve (primary) and Reject; ≤ 1† pending at a time. The backend enforces it, not only the UI. No approvals for read-only steps.
- **Reversibility:** every agent change can be undone or reverted, with a before/after preview for edits. One consistent AI label per generated block (not per sentence), removed when the user edits it, with a way back. The activity log records agent actions as "by agent".
- **Long runs (over 10 s):** determinate progress or a step count; Cancel, saying what happens to finished steps; the user may leave the page; notify on completion. Factual claims link to a specific source; say when a source is missing.
- **Errors:** what failed, what already completed, 1 Retry, and a manual way to do it; keep partial results. State uncertainty only when it changes the user's decision.
