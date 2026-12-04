// Handoff files are sealed read-only. Replacing them has to restore owner
// write first: a container started with --cap-drop ALL gives root no
// CAP_DAC_OVERRIDE, so a mode-555 directory cannot be unlinked. The Docker
// test runs that container when Docker is here, and is skipped only when
// Docker is missing (this build has none). Nothing is pulled.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { DockerGate } from "./docker-gate.mjs";
import { DROP, GUARD, PREP, SEAL, dropContainer, holdInput, putContainer, releaseInput } from "./inputs.mjs";

function bind(script, root) {
  return script.replaceAll("/inputs/", `${root}/inputs/`).replaceAll("/handoff", `${root}/handoff`);
}

function sh(script, root, ...args) {
  execFileSync("sh", ["-c", bind(script, root), "sh", ...args], { stdio: "pipe" });
}

// SEAL chowns to root. The stub lets the same script run here, where this
// user is not root, so the overlay branch can be checked without Docker.
function seal(root, name, mode) {
  const script = `chown() { :; }\nstat() { printf '%s\\n' 0; }\n${bind(SEAL, root)}`;
  execFileSync("sh", ["-c", script, "sh", name, mode], { stdio: "pipe" });
}

test("a sealed tree can be replaced and removed, and the agent guard holds", () => {
  assert.match(GUARD, /test "\$\(cat \/handoff\/\.sealed\)" = sealed/);
  assert.doesNotMatch(GUARD, /cat \/handoff\/\.sealed"\)/);
  assert.ok(PREP.indexOf('chmod -R u+w "/inputs/$name"') < PREP.indexOf('rm -rf "/inputs/$name"'));
  assert.ok(PREP.includes("chmod -R u+w /handoff"));
  assert.ok(SEAL.indexOf("chmod -R u+w /handoff") < SEAL.indexOf("rm -rf"));
  assert.ok(DROP.indexOf("chmod -R u+w") < DROP.indexOf("rm -rf"));

  const root = mkdtempSync(join(tmpdir(), "inputs-seal-"));
  mkdirSync(join(root, "inputs"));
  mkdirSync(join(root, "handoff"));
  try {
    sh(PREP, root, "handoff");
    const inputs = join(root, "inputs", "handoff");
    writeFileSync(join(inputs, "I-1.patch"), "old\n");
    execFileSync("chmod", ["-R", "a-w", inputs]);
    assert.throws(() => execFileSync("rm", ["-rf", inputs], { stdio: "pipe" }));
    sh(PREP, root, "handoff");
    assert.equal(existsSync(join(inputs, "I-1.patch")), false, "the next put drops the sealed copy");
    writeFileSync(join(inputs, "I-1.patch"), "new\n");

    const handoff = join(root, "handoff");
    writeFileSync(join(handoff, "I-1.patch"), "old\n");
    writeFileSync(join(handoff, ".sealed"), "sealed\n");
    execFileSync("chmod", ["-R", "a-w", handoff]);
    execFileSync("sh", ["-c", 'find "$1" -type d -exec chmod a+rx {} +', "x", handoff]);
    assert.throws(() => execFileSync("rm", ["-f", join(handoff, "I-1.patch")], { stdio: "pipe" }));
    sh(DROP, root, "handoff");
    assert.equal(existsSync(join(handoff, "I-1.patch")), false, "drop removes the sealed handoff");
    assert.equal(existsSync(inputs), false, "drop removes /inputs/handoff");

    execFileSync("chmod", ["u+w", handoff]);
    mkdirSync(inputs, { recursive: true });
    for (const dir of [inputs, handoff]) {
      writeFileSync(join(dir, ".sealed"), "sealed\n");
      execFileSync("chmod", ["a-w", join(dir, ".sealed")]);
      execFileSync("chmod", ["a-w", dir]);
    }
    sh(GUARD, root, inputs, "handoff");
    assert.equal(existsSync(join(handoff, ".sealed")), true);
    assert.equal(existsSync(join(handoff, "probe")), false);
    assert.throws(() => writeFileSync(join(handoff, "extra.txt"), "x\n"));

    sh(PREP, root, "handoff", "overlay");
    assert.equal(readFileSync(join(inputs, ".sealed"), "utf8").trim(), "sealed", "overlay prep keeps a held file");
    writeFileSync(join(inputs, "added.txt"), "added\n");
    writeFileSync(join(handoff, "held.txt"), "held\n");
    seal(root, "handoff", "overlay");
    assert.equal(readFileSync(join(handoff, "held.txt"), "utf8"), "held\n", "overlay does not delete a file the other run holds");
    assert.equal(readFileSync(join(handoff, "added.txt"), "utf8"), "added\n", "overlay adds the new file at /handoff");
    assert.equal(readFileSync(join(inputs, "added.txt"), "utf8"), "added\n");
    assert.equal(readFileSync(join(handoff, ".sealed"), "utf8").trim(), "sealed");
    sh(GUARD, root, inputs, "handoff");
    assert.throws(() => writeFileSync(join(handoff, "nope.txt"), "x\n"));
    assert.throws(() => writeFileSync(join(inputs, "nope.txt"), "x\n"));
    execFileSync("chmod", ["-R", "u+w", root]);
    seal(root, "handoff", "replace");
    assert.equal(existsSync(join(handoff, "held.txt")), false, "a replace removes a file the source no longer has");
    assert.equal(readFileSync(join(handoff, "added.txt"), "utf8"), "added\n");
  } finally {
    execFileSync("chmod", ["-R", "u+w", root]);
    rmSync(root, { recursive: true, force: true });
  }
});

function dockerAvailable() {
  try {
    execFileSync("docker", ["version"], { stdio: "ignore", timeout: 8000 });
    return true;
  } catch {
    return false;
  }
}

function image() {
  for (const name of ["busybox", "debian:bookworm-slim", "alpine", "jaiph-factory/worker:latest"]) {
    try {
      execFileSync("docker", ["image", "inspect", name], { stdio: "ignore", timeout: 8000 });
      return name;
    } catch {
      // The next image.
    }
  }
  return "";
}

test("an agent in a capability-dropped container cannot change handoff files, a second put replaces them, and an overlay put keeps a held file", { skip: dockerAvailable() ? false : "Docker is not available", timeout: 120000 }, async (t) => {
  const have = image();
  assert.ok(have, "Docker is available but no local image (busybox, alpine, debian:bookworm-slim, or the worker image) is present; nothing is pulled");
  const dir = mkdtempSync(join(tmpdir(), "handoff-docker-"));
  writeFileSync(join(dir, "I-1.patch"), "diff\n");
  const name = `jaiph-inputs-${process.pid}`;
  const gate = new DockerGate({ log() {} });
  const run = (args, input) => gate.call(args, { input });
  t.after(async () => {
    await gate.call(["rm", "-f", name]);
    rmSync(dir, { recursive: true, force: true });
  });
  const started = await gate.call(["run", "-d", "--name", name, "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "10001:10001", "--tmpfs", "/inputs:mode=755,size=64m", "--tmpfs", "/handoff:mode=755,size=64m", "--network", "none", "--entrypoint", "sleep", have, "180"]);
  assert.equal(started.ok, true, started.stderr);

  async function denied(path, text) {
    for (const [verb, command] of [
      ["overwrite", `echo x >> ${path}/I-1.patch`],
      ["delete", `rm ${path}/I-1.patch`],
      ["add", `touch ${path}/probe`],
    ]) {
      const attempt = await gate.call(["exec", name, "sh", "-c", command]);
      assert.equal(attempt.ok, false, `${verb} ${path} must fail`);
    }
    const body = await gate.call(["exec", name, "cat", `${path}/I-1.patch`]);
    assert.equal(body.stdout, text, `${path} is unchanged`);
    const probe = await gate.call(["exec", name, "sh", "-c", `test ! -e ${path}/probe`]);
    assert.equal(probe.ok, true, `no new file in ${path}`);
  }

  await putContainer(run, name, "handoff", dir);
  const read = await gate.call(["exec", name, "cat", "/handoff/I-1.patch"]);
  assert.equal(read.stdout, "diff\n", "the run reads the patch at /handoff");
  const owner = await gate.call(["exec", "-u", "0", name, "stat", "-c", "%u", "/inputs/handoff/I-1.patch"]);
  if (owner.ok) assert.equal(owner.stdout.trim(), "0", "root owns the file");
  await denied("/handoff", "diff\n");
  await denied("/inputs/handoff", "diff\n");

  writeFileSync(join(dir, "I-1.patch"), "next\n");
  await putContainer(run, name, "handoff", dir);
  const replaced = await gate.call(["exec", name, "cat", "/handoff/I-1.patch"]);
  assert.equal(replaced.stdout, "next\n", "the second put is what the run reads");
  const replacedInputs = await gate.call(["exec", name, "cat", "/inputs/handoff/I-1.patch"]);
  assert.equal(replacedInputs.stdout, "next\n");
  await denied("/handoff", "next\n");
  await denied("/inputs/handoff", "next\n");

  const extra = mkdtempSync(join(tmpdir(), "handoff-overlay-"));
  writeFileSync(join(extra, "notes.txt"), "kept\n");
  t.after(() => rmSync(extra, { recursive: true, force: true }));
  await putContainer(run, name, "handoff", extra, "overlay");
  const held = await gate.call(["exec", name, "cat", "/handoff/I-1.patch"]);
  assert.equal(held.stdout, "next\n", "an overlay put leaves the file a run already holds");
  const added = await gate.call(["exec", name, "cat", "/handoff/notes.txt"]);
  assert.equal(added.stdout, "kept\n", "the overlay put adds the new file");
  const heldInputs = await gate.call(["exec", name, "cat", "/inputs/handoff/I-1.patch"]);
  assert.equal(heldInputs.stdout, "next\n");
  const addedInputs = await gate.call(["exec", name, "cat", "/inputs/handoff/notes.txt"]);
  assert.equal(addedInputs.stdout, "kept\n");
  await denied("/handoff", "next\n");
  await denied("/inputs/handoff", "next\n");
  const note = await gate.call(["exec", name, "sh", "-c", "echo x >> /handoff/notes.txt"]);
  assert.equal(note.ok, false, "the new file is sealed too");

  await dropContainer(run, name, "handoff");
  const gone = await gate.call(["exec", "-u", "0", name, "sh", "-c", "test ! -e /handoff/I-1.patch && test ! -e /handoff/notes.txt && test ! -e /handoff/.sealed && test ! -d /inputs/handoff"]);
  assert.equal(gone.ok, true, gone.stderr);
});

// A fake connector whose files live in a map. remove is slow, put is instant.
async function fakeWorker({ failRemove = false } = {}) {
  const files = new Set();
  const log = [];
  const connector = {
    async put(name, dir, mode) {
      log.push("put:start");
      if (mode === "replace") files.clear();
      files.add(dir);
      log.push("put:end");
    },
    async remove() {
      log.push("remove:start");
      await new Promise((r) => setTimeout(r, 30));
      if (failRemove) { log.push("remove:fail"); throw new Error("remove failed"); }
      files.clear();
      log.push("remove:end");
    },
  };
  return { worker: { connector }, files, log };
}

test("a put waits for a remove on the same worker, so the new run sees only its own files", async () => {
  const { worker, files, log } = await fakeWorker();
  const workers = { config: { handoffDir: "old" } };
  await holdInput(workers, worker);
  const released = releaseInput(workers, worker);
  assert.equal(workers.inputHolds.has(worker), false, "the hold count is zero while the remove runs");
  workers.config.handoffDir = "new";
  await holdInput(workers, worker);
  await released;
  assert.deepEqual(log.slice(2), ["remove:start", "remove:end", "put:start", "put:end"]);
  assert.deepEqual([...files], ["new"], "the new file is there and the old one is gone");
});

test("a failing remove does not block the next put", async () => {
  const { worker, log } = await fakeWorker({ failRemove: true });
  const workers = { config: { handoffDir: "d" } };
  await holdInput(workers, worker);
  await assert.rejects(releaseInput(workers, worker), /remove failed/);
  await holdInput(workers, worker);
  assert.deepEqual(log.slice(-2), ["put:start", "put:end"]);
});
