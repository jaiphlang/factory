// Read-only access to the factories below this one: the issues, progress and
// runs of every child, grandchild and further down. A factory asks only its
// own children, with their tokens, and only with GET; a grandchild is read
// through its parent's same endpoint. So the reach is the subtree: never a
// sibling and never the parent. The one write, an issue action, is needs.mjs.
// `landed` is the one extra read: the child's own status, reduced to its
// landed snapshot, so a sibling factory can mount that path
// (server/factory/siblings.mjs).
//
// Agents get the same data as files: the control plane copies it into the
// handoff directory, which agents see read-only (/handoff in Docker). A file
// there is the answer of the endpoint with the same path.

import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { HttpError } from "../core/errors.mjs";
import { MAX_DEPTH, factoryStage, factoryTree } from "./factories.mjs";
import { allChildren, isSelf, request } from "./remote.mjs";

// How often the agents' copy is refreshed while the factory has children.
export const SNAPSHOT_MS = 60_000;
// Issues per factory whose detail is copied for the agents.
const DETAIL_LIMIT = 300;
const ID = /^[a-z0-9][a-z0-9_-]{0,40}$/;
const KEY = /^[A-Za-z0-9][\w.~-]{0,199}$/;

// This factory's own progress: its stage, the issues by state, those that
// wait for a human, and the runs in flight.
export function ownProgress(factory) {
  const issues = factory.store.listIssues();
  const counts = {};
  for (const issue of issues) counts[issue.state] = (counts[issue.state] ?? 0) + 1;
  return {
    name: factory.config.project,
    ...factoryStage(factory),
    paused: factory.paused,
    counts,
    in_flight: factory.store.state.active.map((entry) => ({ def: entry.def, issue: entry.issue ?? "", run_id: entry.run_id, started_at: entry.started_at })),
    last_error: factory.lastError ?? "",
  };
}

// Whether `rest` (what follows a child id) names data that may be read.
function readable(rest, depth) {
  const [what, key, ...more] = rest;
  if (what === "issues" || what === "runs") return !more.length && (key === undefined || KEY.test(key));
  if (what === "progress" || what === "landed") return rest.length === 1;
  if (what === "children") return key === undefined || (depth < MAX_DEPTH && ID.test(key) && readable(more, depth + 1));
  return false;
}

// Reads `segments` of a child's data: [child id, "issues"], [id, "issues",
// issue id], [id, "progress"], [id, "runs"], [id, "runs", run key],
// [id, "children"], or [id, "children", grandchild id, ...] further down.
// The child's landed snapshot, taken from its own /api/status and reduced
// to the fields a sibling needs. The rest of that status is not passed on.
async function childLanded(factory, id) {
  const child = allChildren(factory).find((entry) => entry.id === id);
  if (!child || isSelf(factory, child.url)) throw new HttpError(404, `no child "${id}" here: a factory reads only the factories below it`);
  try {
    const status = await request(factory, child, "GET", "/status");
    const landed = status?.landed;
    if (!landed || typeof landed.path !== "string" || !landed.path) throw new HttpError(502, `child "${id}" has no landed snapshot`);
    let clone = String(status.clone?.path ?? "");
    try { if (clone) clone = realpathSync(clone); } catch { /* keep the reported path */ }
    return { path: landed.path, commit: String(landed.commit ?? ""), host: String(landed.host ?? ""), clone };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(error.status === 404 ? 404 : 502, error.message);
  }
}

export async function readChild(factory, segments) {
  const [id, ...rest] = segments;
  if (rest.length === 1 && rest[0] === "landed") return childLanded(factory, id);
  if (!readable(rest, 1)) throw new HttpError(404, "read issues, issues/<id>, progress, runs, runs/<key>, landed or children of a child");
  const child = allChildren(factory).find((entry) => entry.id === id);
  if (!child || isSelf(factory, child.url)) throw new HttpError(404, `no child "${id}" here: a factory reads only the factories below it`);
  try {
    return await request(factory, child, "GET", `/${rest.map(encodeURIComponent).join("/")}`);
  } catch (error) {
    throw new HttpError(error.status === 404 ? 404 : 502, error.message);
  }
}

// Every factory below this one, as a flat list. `path` is the child ids from
// here down, joined by "/".
export async function descendants(factory) {
  const { tree } = await factoryTree(factory, { up: 0 });
  const out = [];
  const walk = (nodes, above) => {
    for (const node of nodes) {
      const path = above ? `${above}/${node.id}` : node.id;
      out.push({ path, id: node.id, name: node.name, url: node.url, stage: node.stage, reachable: node.reachable, error: node.error });
      walk(node.children, path);
    }
  };
  walk(tree.children, "");
  return { children: out };
}

// The endpoint path of a descendant: "web/api" is children/web/children/api.
const segmentsOf = (path) => path.split("/").flatMap((id, index) => (index ? ["children", id] : [id]));

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function put(root, relative, data) {
  const file = join(root, `${relative}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

// One descendant's data into `next`; an issue's detail is copied again only
// when it changed since the last copy in `root`.
async function copyOne(factory, root, next, entry) {
  const segments = segmentsOf(entry.path);
  const where = segments.join("/");
  const read = (...rest) => readChild(factory, [...segments, ...rest]);
  const [issues, progress, runs] = await Promise.all([read("issues"), read("progress"), read("runs")]);
  put(next, `${where}/issues`, issues);
  put(next, `${where}/progress`, progress);
  put(next, `${where}/runs`, runs);
  const before = new Map((readJson(join(root, `${where}/issues.json`))?.issues ?? []).map((issue) => [issue.id, issue.updated_at]));
  for (const issue of (issues?.issues ?? []).slice(0, DETAIL_LIMIT)) {
    if (!KEY.test(String(issue.id ?? ""))) continue;
    const old = before.get(issue.id) === issue.updated_at && readJson(join(root, `${where}/issues/${issue.id}.json`));
    put(next, `${where}/issues/${issue.id}`, old || (await read("issues", issue.id)));
  }
}

async function snapshot(factory) {
  const root = join(factory.config.handoffDir, "children");
  const next = join(factory.config.handoffDir, ".children-next");
  if (!allChildren(factory).length) {
    rmSync(root, { recursive: true, force: true });
    return;
  }
  rmSync(next, { recursive: true, force: true });
  mkdirSync(next, { recursive: true });
  const { children } = await descendants(factory);
  for (const entry of children) {
    if (!entry.reachable) continue;
    try {
      await copyOne(factory, root, next, entry);
    } catch (error) {
      Object.assign(entry, { reachable: false, error: error.message });
    }
  }
  put(next, "index", { at: new Date().toISOString(), children });
  rmSync(root, { recursive: true, force: true });
  renameSync(next, root);
}

// Refreshes the agents' read-only copy of the descendants' data. A call
// while one runs joins it. Nothing is written to a child.
export async function snapshotChildren(factory) {
  factory.childSnapshot ??= snapshot(factory)
    .catch((error) => factory.log(`could not copy the child factories' data: ${error.message}`))
    .finally(() => {
      factory.childSnapshot = null;
    });
  return factory.childSnapshot;
}

