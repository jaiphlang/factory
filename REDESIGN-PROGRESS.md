# Redesign progress (working notes; delete before merging)

Branch `redesign` in worktree ~/projects/jaiph-factory-redesign, off main ccf2ac2.
Spec: docs/contract.md (the target contract, written as current state).
Design reference: https://claude.ai/artifact/LRZf6kJd1LTeHjgaJDvEtk

Phases (commit each, run touched tests + full suite at the end on macOS):
1. [x] Contract + flows layout: contract.json = triage, build, rewire, review, integrate, ship, sync, undo, save_files, capacity, selfcheck, agent_ping (+ optional ask, doctor). flows/factory.jh = thin registry calling `main` of flows/<stage>.jh. Worker sets JAIPH_AGENT_BACKEND_IMPORT_UNLOCK=1 (+ CLAUDE/CURSOR flags unlock) so stage files choose models per step.
2. [ ] Order flip + merge queue: Build -> Review -> (gates/human approve) -> Integrate (batch, replay, recover, full tests, land as last step). Remove freshen off-lane rebase and the separate land stage; free git apply --check after landing marks conflicts; guard: compareReplay "changed" sends back to Review.
3. [ ] sync.jh (rebase, recover, rewritten map, no land_merge/resolve_sync issue build), undo.jh (drop unshipped / needs_change -> submitted-patch "Undo I-x" issue), ship required (no pull_into, no after_pull).
4. [ ] UI: circles New, Triage, Plan, Build, Review, Integrate, Done, Closed (no line to Closed); run tags integrate; help/captions; old-terms test.
5. [ ] agents.jh named consts + readings schema (quota, out_of_quota, spend per stage) + tier by risk (7) + triage quick + cross-model review + per-step time budgets (told + enforced on whole run, no retry).
6. [ ] Typed results via jaiph `returns` enums/arrays. Jaiph landed it in def0ef25 (2026-11-27 11:50); ~/.local/bin/jaiph 0.16.1 built 11:51 has it (enum + [{...}] compile; malformed enum is E_PARSE). CHECK: the Docker worker image's jaiph must have it too (rebuild image or mount host jaiph) before relying on it.
7. [ ] Customization: github import/comment, run_command, audits out of contract.json (server keeps generic schedule dispatch; write-back via API/outcomes).
8. [x] docs/contract.md written; README index. [ ] pipeline/workflows/checking-and-landing docs updated to match.
9. [ ] Full suite on macOS, merge to main (factory paused), ship + restart, one real issue end to end.

Decisions log:
- State ids stay (stored); meanings remap: built = waiting for agent review; reviewing; approved = waiting for Integrate; merging = integrating; review = waits for you.
- Phase 1 kept today's parameters for the renamed stages (review = review_patch's, integrate = check_patch's, rewire = edit_flows', undo = revert's); docs/contract.md's target parameters (review `tests`, integrate `ids, patches, …`, undo `shipped`, sync `feedback, readings`, ship `commit`) come with the behaviour phases. land, land_merge, resolve_sync, check_batch, pull_into stay exported from factory.jh as "internal, not contract". The worker does not set JAIPH_AGENT_BACKEND_IMPORT_UNLOCK yet; factory.jh still picks the backend.
