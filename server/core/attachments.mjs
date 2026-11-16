// Images attached to issues. An image is stored once, named by its content,
// and an issue's text points at it with an ordinary Markdown image:
//
//   ![login screen](attachments/3f9a1c0d7e2b4a65.png)
//
// The same reference works in the request, a plan, or a message, so it
// survives triage splitting a request or folding it into another issue.

import { createHash } from "node:crypto";

// Only raster formats a browser shows as an image and a model can read. SVG
// is left out on purpose: it can carry script.
const KINDS = [
  { ext: "png", type: "image/png", magic: (b) => b.length > 8 && b.readUInt32BE(0) === 0x89504e47 },
  { ext: "jpg", type: "image/jpeg", magic: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: "gif", type: "image/gif", magic: (b) => b.length > 6 && b.toString("latin1", 0, 4) === "GIF8" },
  { ext: "webp", type: "image/webp", magic: (b) => b.length > 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP" },
];

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const ATTACHMENT_NAME = /^[0-9a-f]{16}\.(png|jpg|gif|webp)$/;
const REFERENCE = /attachments\/([0-9a-f]{16}\.(?:png|jpg|gif|webp))\b/g;

// What kind of image the bytes are, judged by their content, or null.
export function imageKind(bytes) {
  return KINDS.find((kind) => kind.magic(bytes)) ?? null;
}

export function contentTypeOf(name) {
  const ext = name.split(".").pop();
  return KINDS.find((kind) => kind.ext === ext)?.type ?? "application/octet-stream";
}

// The stored file name for these bytes.
export function attachmentName(bytes, kind) {
  return `${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}.${kind.ext}`;
}

// The attachment names a text refers to, each once.
export function referencedAttachments(text) {
  return [...new Set([...String(text ?? "").matchAll(REFERENCE)].map((match) => match[1]))];
}

// Points every reference at another directory, for an agent that sees the
// files somewhere else.
export function rewriteAttachments(text, directory) {
  return String(text ?? "").replace(REFERENCE, (_, name) => `${directory}/${name}`);
}
