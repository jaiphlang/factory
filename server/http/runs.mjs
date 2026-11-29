// Routes for the run journal: the list, one run with its steps, step
// output, artifacts, cancelling, the defs the factory exposes, and graphs.
// A run id is looked up in the runs directory, then in the archive; an
// archived run says so ("archived": true).

import { HttpError } from "../core/errors.mjs";
import { graphOf, resolveSource } from "../workspace/index.mjs";
import { statsRoutes } from "./stats.mjs";

// The issue a run belongs to, when it was started for one: the active
// entry first, else the issue that lists the run. Omitted when none.
export function issueOfRun(store, runId) {
  const active = store.state.active.find((entry) => entry.run_id === runId);
  if (active?.issue) return active.issue;
  return store.listIssues().find((issue) => issue.runs?.some((run) => run.run_id === runId))?.id;
}

function withIssue(store, run) {
  const issue = issueOfRun(store, run.run_id);
  return issue ? { ...run, issue } : run;
}

export async function runRoutes(ctx, call) {
  if (await statsRoutes(ctx, call)) return true;
  const { config, store, workers, runs, repo, factory } = ctx;
  const { method, head, id, sub, rest, url, send, download } = call;
  if (head === "runs") {
    // A run of a compressed archived day is unpacked before it is read.
    if (id && id !== "by-id") await runs.ready(id);
    if (!id && method === "GET") {
      const limit = Math.min(200, Number(url.searchParams.get("limit")) || 50);
      const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);
      const list = runs.list({ limit, offset });
      return send(200, { ...list, runs: list.runs.map((run) => withIssue(store, run)) });
    }
    if (id === "by-id" && sub && method === "GET") {
      const active = store.state.active.find((entry) => entry.run_id === sub);
      const key = runs.keyForRunId(sub, { key: active?.key, def: active?.def });
      if (!key) throw new HttpError(404, "run not on disk yet");
      return send(200, { key });
    }
    if (id && !sub && method === "GET") {
      const detail = runs.detail(id);
      if (!detail) throw new HttpError(404, "no such run");
      const active = store.state.active.find((entry) => entry.run_id === detail.run_id);
      return send(200, { ...withIssue(store, detail), cancellable: Boolean(active), graphable: Boolean(resolveSource(config, detail.source)) });
    }
    if (id && sub === "steps" && rest.length === 2 && method === "GET") {
      const output = runs.stepOutput(id, rest[0], rest[1]);
      if (!output) throw new HttpError(404, "no such step output");
      return send(200, output);
    }
    if (id && sub === "artifacts" && rest.length && method === "GET") {
      const found = runs.artifactFile(id, rest.join("/"));
      if (!found) throw new HttpError(404, "no such artifact");
      return download(runs.stream(found.file), found.size, rest.at(-1));
    }
    if (id && sub === "cancel" && method === "POST") {
      const detail = runs.summarize(id);
      if (!detail) throw new HttpError(404, "no such run");
      const active = store.state.active.find((entry) => entry.run_id === detail.run_id);
      // Settling reads this as your cancel, not as a failure. A session, an
      // API token and FACTORY_TOKEN all count as a person.
      const who = { caller: "human", reason: `cancelled through the API (run ${detail.run_id})` };
      if (active) factory.markCancelled(active, who);
      else factory.log?.(`cancel: human cancelled run ${String(detail.run_id).slice(0, 8)}: ${who.reason}`);
      await workers.byRun(active ?? { run_id: detail.run_id }).cancel(detail.run_id);
      return send(202, { ok: true });
    }
  }

  if (head === "defs" && method === "GET") return send(200, { defs: await workers.host.defs() });

  if (head === "graph" && method === "GET") {
    const source = url.searchParams.get("source") ?? "factory.jh";
    const file = resolveSource(config, source);
    if (!file) throw new HttpError(404, `cannot find ${source} to graph`);
    try {
      const graph = await graphOf(config, { file, def: url.searchParams.get("def") ?? "main", depth: url.searchParams.get("depth") ?? "2", head: repo.head() });
      return send(200, graph);
    } catch (error) {
      throw new HttpError(422, error.message);
    }
  }
  return false;
}
