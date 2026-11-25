# The Help page's assistant

**Summary.** The right-hand column of the Help page answers questions about this factory: what its issues are and where they stand, what a setting means, why something waits. A question runs the `quick` tier agent from `agents.jh` once, with a snapshot of the factory's issues and settings. The assistant is read-only: it cannot create, edit or approve anything. Every question costs one agent run and counts against the daily budget. This page is the owner of what the assistant sees, what it may do, and its limits.

## Cost

A question is one agent run of the `ask` def, so it costs what a short prompt to the quick-tier model costs. It counts like any other agent run against [`policy.max_runs_per_day`](configuration.md), and the panel shows how many runs the last 24 hours used. It also takes one of the [agent slots](pipeline.md#what-runs-at-once) (`policy.max_agents`).

## What it sees

The control plane builds the snapshot for each question (`server/factory/assistant.mjs`):

- **Settings:** project, version, base branch, isolation, paused, the check command, the merge policy, sensitive paths, the limits, the usage gate and the agent of each tier, and schedules by id, cron and def. A schedule's shell command and child factories are left out: they can hold credentials.
- **Issues:** up to 200, newest first, with id, state, priority, risk and title, and the summary triage wrote. The 30 newest open issues also show the start of their plan or request.
- **Untrusted issues** (from a tracker author who is not trusted, or one that took in such input) show only id, state, priority and a clipped title, with an `[untrusted: author not trusted]` marker. Their request, plan and summary are left out, so text an outside author wrote cannot steer the answer: the same rule triage's backlog follows ([the pipeline](pipeline.md)).
- **Secrets** are masked in the whole snapshot (`server/core/redact.mjs`): `NAME=value` pairs whose name says token, secret, password or key, bearer credentials, passwords in URLs, and tokens with a known prefix. The factory's tokens, the worker log and the environment are never in it.
- **The chat so far:** the browser sends its last six questions and answers with each question. The factory does not save the chat; it keeps the last 20 answers in memory until the page has read them. The run itself has a journal under Runs, like every run.

## Read-only by construction

- The `ask` def in `factory.jh` runs the agent with no tools: Claude with `--permission-mode default`, no MCP servers and every built-in tool disallowed; Cursor in `--mode ask` without `--force`. The agent can read nothing but its prompt and can run or write nothing.
- The endpoint changes no issue, setting, schedule or file. It only starts the run, which the dispatch log records like any agent run.
- In Docker isolation the agent worker also sees the clone read-only ([Isolation](isolation.md)).

## Limits and messages

A question is refused, with what to do instead, when:

| Case | Status | Message says |
|---|---|---|
| The daily budget is used up | 409 | how many runs were used; ask later or raise the runs per day in Settings |
| The usage gate is holding | 409 | why no agent has capacity |
| The workflows have no `ask` def | 409 | load the shipped `factory.jh` on the Flows page |
| A question is still being answered | 429 | wait for that answer |
| 20 questions in the last hour | 429 | when to ask again |
| Every agent slot is busy | 503 | ask again when a run finishes |
| An empty question, or one over 2000 characters | 400 | the rule |

A run that fails or returns nothing shows its error in the panel, and the question goes back into the box. Jaiph retries a failing agent a few times before the run fails, so that can take minutes.

## API

| Call | What it does |
|---|---|
| `POST /api/assistant` `{question, history}` | Starts the `ask` run. `history` is a list of `{question, answer}`; the last six are used. Returns 202 `{run_id}`. |
| `GET /api/assistant/:run_id` | `{state: "running"}`, `{state: "done", answer}` or `{state: "failed", error}`. 404 once the answer is no longer kept. |

`ask` is an optional def in [contract.json](../contract.json): workflows without it still load, and the assistant says how to add it.
