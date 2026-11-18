// Image, audio and video files in a patch: the raw endpoint and the diff view,
// on fakes (the route is called directly; there is no browser in the suite).

import assert from "node:assert/strict";
import { test } from "node:test";

class FakeNode {}
class Text extends FakeNode {
  constructor(text) { super(); this.text = text; }
  get textContent() { return this.text; }
}
class Element extends FakeNode {
  constructor(tag) { super(); this.tag = tag; this.children = []; this.attrs = {}; this.className = ""; }
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  set textContent(text) { this.children = [new Text(text)]; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  addEventListener() {}
  all(tag) { return this.children.flatMap((child) => (child instanceof Element ? [...(child.tag === tag ? [child] : []), ...child.all(tag)] : [])); }
}
globalThis.Node = FakeNode;
globalThis.document = { createElement: (tag) => new Element(tag), createTextNode: (text) => new Text(text) };

const { diffView } = await import("../web/lib/format.js");
const { issueRoutes } = await import("../server/http/issues.mjs");

const PNG = Buffer.from("89504e470d0a1a0a", "hex");
const issue = { id: "I-1", patch: { base_sha: "abcdef1", paths: ["a.png", "b.html", "c.mp3", "d.png"] } };
const repo = {
  fileAt: (_sha, path) => (path === "d.png" ? null : path === "a.png" ? Buffer.from("old") : Buffer.from("x")),
  fileAfter: (_sha, _patch, path) => (path === "a.png" ? PNG : Buffer.from("y")),
};
const store = { getIssue: () => issue, readPatch: () => "patch" };

async function raw(path, side) {
  const out = {};
  const call = {
    method: "GET", head: "issues", id: "I-1", sub: "raw", url: new URL(`http://x/?path=${encodeURIComponent(path)}&side=${side}`),
    send: (status) => { out.status = status; },
    image: async (stream, size, type, headers) => {
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      Object.assign(out, { status: 200, bytes: Buffer.concat(chunks), size, type, headers });
    },
  };
  try {
    await issueRoutes({ store, repo }, call);
  } catch (error) {
    out.status = error.status;
  }
  return out;
}

test("the raw endpoint serves both sides with the right type and safe headers", async () => {
  const after = await raw("a.png", "after");
  assert.deepEqual([after.status, after.type, after.size], [200, "image/png", PNG.length]);
  assert.deepEqual(after.bytes, PNG);
  assert.equal(after.headers["content-security-policy"], "sandbox");
  assert.equal((await raw("a.png", "before")).bytes.toString(), "old");
  assert.equal((await raw("c.mp3", "after")).type, "audio/mpeg");
});

test("the raw endpoint refuses other paths, other types and missing sides", async () => {
  assert.equal((await raw("secret.png", "after")).status, 404);
  assert.equal((await raw("b.html", "after")).status, 415);
  assert.equal((await raw("d.png", "before")).status, 404);
});

const patch = (...files) => files.map(([path, extra = ""]) => `diff --git a/${path} b/${path}\n${extra}--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n`).join("");
const rawUrl = (path, side) => `/raw?path=${path}&side=${side}`;

test("the diff view shows media for media paths and hunks for the rest", () => {
  const view = diffView(patch(["a.png"], ["m.mp4"], ["s.ogg"], ["x.js"]), { key: "k", rawUrl });
  const img = view.all("img");
  assert.deepEqual(img.map((node) => node.attrs.src), [rawUrl("a.png", "before"), rawUrl("a.png", "after")]);
  assert.equal(view.all("video").length, 2);
  assert.equal(view.all("audio").length, 2);
  assert.equal(view.all("video")[0].attrs.controls, "");
  assert.match(view.textContent, /\+b/);
  assert.equal(view.all("button").length, 0);
});

test("an added image shows only After and a deleted one only Before", () => {
  const added = diffView(patch(["n.png", "new file mode 100644\n"]), { rawUrl });
  assert.deepEqual(added.all("img").map((node) => node.attrs.src), [rawUrl("n.png", "after")]);
  const deleted = diffView(patch(["o.png", "deleted file mode 100644\n"]), { rawUrl });
  assert.deepEqual(deleted.all("img").map((node) => node.attrs.src), [rawUrl("o.png", "before")]);
});

test("without a raw url a media file stays a plain diff", () => {
  assert.equal(diffView(patch(["a.png"])).all("img").length, 0);
});
