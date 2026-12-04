// Routes for what lives under .jaiph: browsing and editing files, saving them
// through the validated commit path, workflow edits by prompt, and skills.

import { HttpError } from "../core/errors.mjs";
import { STEPS, checkPath, sha256 } from "../workspace/index.mjs";

export async function fileRoutes({ config, store, factory, repo, files, skills }, { method, head, id, sub, body, url, send, by = "human" }) {
  if (head === "files") {
    if (!id && method === "GET") {
      const path = url.searchParams.get("path");
      if (!path) return send(200, { files: files.tree(), head: repo.head(), drift: repo.shippedDrift(), runs_dir: config.runsDir, flows: config.flowsRel });
      return send(200, { path, content: files.read(path), head: repo.head() });
    }
    if (id === "shipped" && method === "GET") {
      return send(200, { content: files.readShipped(url.searchParams.get("path")) });
    }
    if (id === "check" && method === "POST") {
      return send(200, await files.check(body.path, body.content ?? "", repo.head()));
    }
    if (id === "save" && method === "POST") {
      const list = Array.isArray(body.files) ? body.files : [];
      if (list.length === 0 || list.length > 20) throw new HttpError(400, "send 1 to 20 files");
      const saving = list.map((file) => ({ path: checkPath(file.path, config.flowsRel), content: String(file.content ?? "") }));
      // Adopting a shipped file as it ships now also records that, so the
      // "shipped version changed" notice goes away.
      const shipped = repo.shippedFiles();
      const recordPath = ".jaiph/factory/shipped.json";
      let record = null;
      for (const file of saving) {
        const key = repo.shippedKeyFor(file.path);
        if (key && shipped[key] && shipped[key] === sha256(Buffer.from(file.content))) {
          record ??= JSON.parse(files.read(recordPath));
          record.files[key] = shipped[key];
        }
      }
      if (record && !saving.some((file) => file.path === recordPath)) {
        saving.push({ path: recordPath, content: `${JSON.stringify(record, null, 2)}\n` });
      }
      const names = list.map((file) => file.path.split("/").pop()).join(", ");
      const message = String(body.message ?? "").trim().slice(0, 200) || `Edit ${names} in the factory UI`;
      const run = await factory.saveFiles(saving, message, [], by);
      return send(202, { run_id: run.run_id });
    }
    if (id === "keep" && method === "POST") {
      // Keep this repository's copies: record the shipped versions as seen,
      // so the notice returns only when a shipped file changes again.
      const shipped = repo.shippedFiles();
      const recordPath = ".jaiph/factory/shipped.json";
      const record = JSON.parse(files.read(recordPath));
      const kept = repo.shippedDrift().filter((item) => shipped[item.shipped]);
      if (kept.length === 0) throw new HttpError(400, "every shipped workflow file already matches what was recorded");
      for (const item of kept) record.files[item.shipped] = shipped[item.shipped];
      const run = await factory.saveFiles([{ path: recordPath, content: `${JSON.stringify(record, null, 2)}\n` }],
        `Keep this repository's ${kept.length} workflow file(s); mark the shipped versions as seen`, [], by);
      return send(202, { run_id: run.run_id });
    }
    if (id === "saves" && sub && method === "GET") {
      const record = store.state.saves[sub];
      return send(200, record ?? { status: "running" });
    }
    if (id === "prompt" && method === "POST") {
      return send(201, await factory.createFlowEdit(body.instruction, by));
    }
  }

  if (head === "skills") {
    // Every change here is a commit through the validated save path.
    const commit = async (list, message, remove = []) => {
      const run = await factory.saveFiles(list.map((file) => ({ path: checkPath(file.path), content: file.content })), message, remove.map(checkPath), by);
      return send(202, { run_id: run.run_id });
    };
    if (!id && method === "GET") return send(200, { steps: STEPS, skills: skills.skills() });
    if (method !== "POST") return false;
    if (!id) return commit(skills.newSkill(body), `Add the ${body.name} skill`);
    // Fetching only shows a skill for review; installing commits it.
    if (id === "fetch" && !sub) return send(200, await skills.fetchGithubSkill(body, config.env.GITHUB_TOKEN ?? ""));
    if (id === "install" && !sub) {
      return commit(skills.installSkill(body), `Add the ${body.name} skill${body.source ? ` from ${String(body.source).slice(0, 120)}` : ""}`);
    }
    if (sub === "stages") return commit(skills.assignSkill(id, body.stages), `Change which steps use the ${id} skill`);
    if (sub === "remove") {
      const change = skills.removeSkill(id);
      return commit(change.files, `Remove the ${id} skill`, change.remove);
    }
  }
  return false;
}
