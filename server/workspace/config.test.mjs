// The worker image: what a valid reference is, and which source wins.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { DEFAULT_WORKER_IMAGE, applyBehaviour, loadConfig, resolveWorkerImage, savedWorkerImage, validateWorkerImage } from "./config.mjs";

test("a worker image is one reference: name, registry, port, tag or digest", () => {
  for (const image of [
    "worker",
    "jaiph-factory/worker:latest",
    "registry.example:5000/team/worker:1.2.3",
    "ghcr.io/acme/worker@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "Example_Org/worker:Tag-1",
  ]) {
    assert.equal(validateWorkerImage(image), image);
  }
});

test("a worker image with whitespace, shell characters or a leading dash is refused", () => {
  for (const image of [
    "", " ", " worker", "worker ", "my worker", "worker\nother", "worker\t",
    "worker;rm -rf /", "worker&&x", "worker|x", "$(id)", "`id`", "worker$HOME", "a>b", "a<b", "a'b", "a\"b", "a\\b", "a*", "a?", "a!b", "(a)", "a{b}", "a#b", "a~b",
    "-v", "--privileged", "/worker", ".worker", ":tag", "x".repeat(256),
    null, undefined, 5, true, ["worker"], { image: "worker" },
  ]) {
    assert.throws(() => validateWorkerImage(image), /worker_image must be one image reference/, `accepted ${JSON.stringify(image)}`);
  }
});

test("the saved setting wins over FACTORY_WORKER_IMAGE, which wins over the default", () => {
  assert.equal(resolveWorkerImage("saved/worker:1", { FACTORY_WORKER_IMAGE: "env/worker:1" }), "saved/worker:1");
  assert.equal(resolveWorkerImage("", { FACTORY_WORKER_IMAGE: "env/worker:1" }), "env/worker:1");
  assert.equal(resolveWorkerImage("", {}), DEFAULT_WORKER_IMAGE);
  assert.equal(resolveWorkerImage("", { FACTORY_WORKER_IMAGE: "" }), DEFAULT_WORKER_IMAGE, "an empty variable counts as unset");
  assert.equal(DEFAULT_WORKER_IMAGE, "jaiph-factory/worker:latest");
});

test("factory.json's worker_image is read, validated, and absent or empty means none", () => {
  const workspace = mkdtempSync(join(tmpdir(), "factory-config-"));
  try {
    const config = loadConfig({ FACTORY_WORKSPACE: workspace, FACTORY_WORKER_IMAGE: "env/worker:1" });
    assert.equal(config.workerImage, "env/worker:1", "before factory.json is read, the environment applies");
    assert.equal(applyBehaviour(config, { worker_image: "saved/worker:2" }).workerImageSetting, "saved/worker:2");
    assert.equal(applyBehaviour(config, {}).workerImageSetting, "");
    assert.equal(applyBehaviour(config, { worker_image: "" }).workerImageSetting, "");
    assert.throws(() => applyBehaviour(config, { worker_image: "bad image" }), /worker_image must be one image reference/);
    assert.equal(config.workerImage, "env/worker:1", "reading factory.json never changes the running image");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("the launcher reads the setting from the clone, else the repository, else FACTORY_CONFIG when set", () => {
  const workspace = mkdtempSync(join(tmpdir(), "factory-config-"));
  const write = (dir, value) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "factory.json"), JSON.stringify(value));
  };
  try {
    const env = { FACTORY_WORKSPACE: workspace };
    assert.equal(savedWorkerImage(env), "", "no file: no setting");
    write(join(workspace, ".jaiph", "factory"), { worker_image: "repo/worker:1" });
    assert.equal(savedWorkerImage(env), "repo/worker:1", "before the clone exists, the repository's file");
    write(join(workspace, ".jaiph", "factory", "state", "clone", ".jaiph", "factory"), { worker_image: "clone/worker:1" });
    assert.equal(savedWorkerImage(env), "clone/worker:1", "the clone's file, which Settings writes");
    write(join(workspace, "other"), { worker_image: "explicit/worker:1" });
    assert.equal(savedWorkerImage({ ...env, FACTORY_CONFIG: join(workspace, "other", "factory.json") }), "explicit/worker:1");
    write(join(workspace, ".jaiph", "factory", "state", "clone", ".jaiph", "factory"), { worker_image: "bad image" });
    assert.equal(savedWorkerImage(env), "", "an invalid value is left for the start to report");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
