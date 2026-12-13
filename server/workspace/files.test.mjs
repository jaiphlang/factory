// Reads and the Flows tree stay inside the clone: a symlink that points out
// is refused like a missing file and is never walked.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { FileError } from "../core/errors.mjs";
import { fileRoutes } from "../http/files.mjs";
import { Files } from "./files.mjs";

function cloneWithLinks() {
  const root = mkdtempSync(join(tmpdir(), "factory-files-"));
  const cloneDir = join(root, "clone");
  const outside = join(root, "outside.txt");
  const outsideDir = join(root, "outside-dir");
  writeFileSync(outside, "SECRET outside the clone\n");
  mkdirSync(outsideDir);
  writeFileSync(join(outsideDir, "leak.txt"), "leaked through a linked directory\n");
  mkdirSync(join(cloneDir, ".jaiph", "factory"), { recursive: true });
  writeFileSync(join(cloneDir, ".jaiph", "inside.md"), "safe inside\n");
  symlinkSync(outside, join(cloneDir, ".jaiph", "escape.md"));
  symlinkSync(join(cloneDir, ".jaiph", "inside.md"), join(cloneDir, ".jaiph", "alias.md"));
  symlinkSync(outsideDir, join(cloneDir, ".jaiph", "escape-dir"));
  const files = new Files({ cloneDir, flowsRel: ".jaiph/factory/flows", stateDir: join(root, "state"), jaiph: ["jaiph"] });
  return { files, cloneDir, outside };
}

test("read refuses a symlink that leaves the clone, same message as a missing file", () => {
  const { files } = cloneWithLinks();
  assert.throws(() => files.read(".jaiph/escape.md"), (error) => {
    assert.ok(error instanceof FileError);
    assert.equal(error.message, "no such file: .jaiph/escape.md");
    assert.doesNotMatch(error.message, /SECRET|outside/i);
    return true;
  });
});

test("read still opens a symlink whose target stays inside the clone", () => {
  const { files } = cloneWithLinks();
  assert.equal(files.read(".jaiph/alias.md"), "safe inside\n");
  assert.equal(files.read(".jaiph/inside.md"), "safe inside\n");
});

test("tree lists an escaping link as non-editable and does not walk a linked directory out", () => {
  const { files } = cloneWithLinks();
  const listing = files.tree();
  const byPath = Object.fromEntries(listing.map((entry) => [entry.path, entry]));
  assert.deepEqual(byPath[".jaiph/escape.md"], { path: ".jaiph/escape.md", dir: false, size: 0, editable: false });
  assert.deepEqual(byPath[".jaiph/escape-dir"], { path: ".jaiph/escape-dir", dir: false, size: 0, editable: false });
  assert.ok(!listing.some((entry) => entry.path.includes("leak.txt")), "must not follow the escaping directory");
  assert.equal(byPath[".jaiph/alias.md"].editable, true);
  assert.equal(byPath[".jaiph/inside.md"].editable, true);
});

test("GET /files?path= returns an error for an escaping symlink, not the target text", async () => {
  const { files } = cloneWithLinks();
  let status = 0;
  let body = null;
  const send = (code, payload) => {
    status = code;
    body = payload;
    return payload;
  };
  await assert.rejects(
    () => fileRoutes({ config: { flowsRel: ".jaiph/factory/flows" }, files }, {
      method: "GET",
      head: "files",
      id: undefined,
      sub: undefined,
      body: {},
      url: new URL("http://127.0.0.1/api/files?path=.jaiph%2Fescape.md"),
      send,
    }),
    (error) => {
      assert.ok(error instanceof FileError);
      assert.equal(error.message, "no such file: .jaiph/escape.md");
      assert.doesNotMatch(error.message, /SECRET/);
      return true;
    },
  );
  assert.equal(status, 0);
  assert.equal(body, null);
});

test("tree does not walk a flows directory that is a symlink out of the clone", () => {
  const root = mkdtempSync(join(tmpdir(), "factory-files-flows-"));
  const cloneDir = join(root, "clone");
  const outsideDir = join(root, "outside-flows");
  mkdirSync(cloneDir);
  mkdirSync(outsideDir);
  writeFileSync(join(outsideDir, "secret.jh"), "export def leak() {}\n");
  symlinkSync(outsideDir, join(cloneDir, "flows"));
  const files = new Files({ cloneDir, flowsRel: "flows", stateDir: join(root, "state"), jaiph: ["jaiph"] });
  assert.deepEqual(files.tree(), []);
  assert.throws(() => files.read("flows/secret.jh"), (error) => {
    assert.ok(error instanceof FileError);
    assert.equal(error.message, "no such file: flows/secret.jh");
    return true;
  });
});
