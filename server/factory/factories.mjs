// The tree of factories: this one, the children it delegates to, theirs, and
// the parent above it. Each factory reports its own stage; a child that does
// not answer is shown as stopped. A direct child can be started and stopped,
// which is the child's own pause switch: nothing is deleted and the issues
// delegated to it stay delegated.

import { randomUUID } from "node:crypto";

import { ActionError } from "../core/errors.mjs";
import { allChildren, isSelf, request } from "./remote.mjs";

// How far the tree is followed up and down from the factory that is asked.
export const MAX_DEPTH = 8;
// Each level below a call adds this much to its timeout, so a deep child
// that does not answer is reported by its own parent before the top call gives up.
const LEVEL_MS = 1500;
const STAGES = ["triage", "plan", "build", "review", "idle", "stopped"];

// Where an agent works, latest stage first, then where a human is waited for.
const WORKING = [["review", ["reviewing", "merging", "landing"]], ["build", ["building", "delegated"]], ["triage", ["triaging"]]];
const WAITING = [["review", ["review"]], ["plan", ["plan_review"]]];

// A random id per running factory, so a factory finds itself in a tree its
// parent sent back. It changes on restart.
const instances = new WeakMap();

function instanceOf(factory) {
  if (!instances.has(factory)) instances.set(factory, randomUUID());
  return instances.get(factory);
}

// What this factory is doing now: stopped when paused, else the latest stage
// an agent works in, else the latest one waiting for a human, else idle.
export function factoryStage(factory) {
  if (factory.paused) return { stage: "stopped", working: false, detail: "paused" };
  const counts = {};
  for (const issue of factory.store.listIssues()) counts[issue.state] = (counts[issue.state] ?? 0) + 1;
  const detail = [...WORKING, ...WAITING].flatMap(([, states]) => states).filter((state) => counts[state])
    .map((state) => `${counts[state]} ${state.replace("_", " ")}`).join(", ");
  const working = WORKING.find(([, states]) => states.some((state) => counts[state]));
  const waiting = WAITING.find(([, states]) => states.some((state) => counts[state]));
  return { stage: (working ?? waiting)?.[0] ?? "idle", working: Boolean(working), detail };
}

const timeoutFor = (levels) => LEVEL_MS * (levels + 1);
const level = (value, fallback) => Math.max(0, Math.min(MAX_DEPTH * 2, Number.isInteger(value) ? value : fallback));

// An address the UI may open: http or https only.
function webAddress(value) {
  try {
    const url = new URL(String(value ?? ""));
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href.replace(/\/+$/, "") : "";
  } catch {
    return "";
  }
}

// A node another factory sent: only the known fields, as plain values.
function clean(node, depth = 0) {
  const raw = node && typeof node === "object" ? node : {};
  const text = (value, limit = 300) => String(value ?? "").slice(0, limit);
  return {
    name: text(raw.name, 120),
    instance: text(raw.instance, 80),
    id: text(raw.id, 80),
    url: webAddress(text(raw.url, 500)),
    stage: STAGES.includes(raw.stage) ? raw.stage : "stopped",
    working: raw.working === true,
    detail: text(raw.detail),
    reachable: raw.reachable !== false,
    error: text(raw.error),
    children: depth < MAX_DEPTH * 2 && Array.isArray(raw.children) ? raw.children.slice(0, 50).map((child) => clean(child, depth + 1)) : [],
  };
}

function unreachable(fields, error) {
  return { name: fields.id ?? "parent", instance: "", id: "", url: "", detail: "", children: [], ...fields, stage: "stopped", working: false, reachable: false, error };
}

// One child and the levels below it, as the child reports them.
async function childNode(factory, child, down) {
  const where = { id: child.id, url: child.url };
  try {
    const answer = await request(factory, child, "GET", `/factories?down=${down}&up=0`, null, timeoutFor(down));
    return { ...clean(answer?.tree), ...where };
  } catch (error) {
    return unreachable(where, error.message);
  }
}

// This factory and `down` levels of children below it.
async function subtree(factory, down) {
  const children = down > 0
    ? await Promise.all(allChildren(factory).filter((child) => !isSelf(factory, child.url)).map((child) => childNode(factory, child, down - 1)))
    : [];
  return { name: factory.config.project, instance: instanceOf(factory), id: "", url: "", ...factoryStage(factory), reachable: true, error: "", children };
}

// The node holding the node with `instance` among its children, or null.
function holderOf(node, instance) {
  if (node.children.some((child) => child.instance === instance)) return node;
  for (const child of node.children) {
    const found = holderOf(child, instance);
    if (found) return found;
  }
  return null;
}

function find(node, instance) {
  if (node.instance === instance) return node;
  for (const child of node.children) {
    const found = find(child, instance);
    if (found) return found;
  }
  return null;
}

// The tree around this factory: from the top of its parents (`up` levels at
// most) down to `down` levels below it. Returns { tree, instance }; the UI
// marks the node with this factory's instance as the current one.
export async function factoryTree(factory, { down, up } = {}) {
  const levelsDown = level(down, MAX_DEPTH);
  const levelsUp = level(up, MAX_DEPTH);
  const instance = instanceOf(factory);
  const parent = factory.config.parent;
  if (!parent || levelsUp === 0 || isSelf(factory, parent.url)) return { tree: await subtree(factory, levelsDown), instance };

  // The parent sends the whole tree, this factory and its children included.
  const ref = { ...parent, id: "parent", label: "the parent factory" };
  let answer;
  try {
    answer = await request(factory, ref, "GET", `/factories?down=${levelsDown + 1}&up=${levelsUp - 1}`, null, timeoutFor(levelsDown + levelsUp));
  } catch (error) {
    return { tree: unreachable({ name: "parent", url: parent.url, children: [await subtree(factory, levelsDown)] }, error.message), instance };
  }
  const tree = clean(answer?.tree);
  const above = find(tree, String(answer?.instance ?? "")) ?? tree;
  // The parent does not list this factory (or did not reach it): add it.
  if (!holderOf(tree, instance)) above.children.push(await subtree(factory, levelsDown));
  // A factory does not know its own address; the one below it does.
  if (!above.url) above.url = parent.url;
  return { tree, instance };
}

// Starts or stops a child: its own pause switch, over its API. Refused when
// the child is already in that state; the outcome is in this factory's Activity.
async function switchChild(factory, id, running, by) {
  const child = allChildren(factory).find((entry) => entry.id === id);
  if (!child) throw new ActionError(`unknown child: ${id}`);
  if (isSelf(factory, child.url)) throw new ActionError(`child "${child.id}" is this factory`);
  const verb = running ? "start" : "stop";
  try {
    const now = await request(factory, child, "GET", "/factories?down=0&up=0");
    const stopped = now?.tree?.stage === "stopped";
    if (stopped !== running) throw new ActionError(`child "${child.id}" is already ${running ? "running" : "stopped"}`);
    await request(factory, child, "POST", "/pause", { paused: !running });
  } catch (error) {
    if (error instanceof ActionError) throw error;
    await factory.store.logDispatch({ at: new Date().toISOString(), kind: "child", note: `could not ${verb} child ${child.id}`, by });
    throw new ActionError(`could not ${verb} child "${child.id}": ${error.message}`);
  }
  await factory.store.logDispatch({ at: new Date().toISOString(), kind: "child", note: `${running ? "started" : "stopped"} child ${child.id}`, by });
  factory.log(`${running ? "started" : "stopped"} child factory ${child.id}`);
  return childNode(factory, child, 0);
}

export async function startChild(factory, id, by = "human") {
  return switchChild(factory, id, true, by);
}

export async function stopChild(factory, id, by = "human") {
  return switchChild(factory, id, false, by);
}
