// Images in issue text. Drop or paste an image into a text field and it is
// uploaded, then referenced at the cursor as ![name](attachments/…). The
// thumbnails under the field show what the text refers to.

import { api, Unauthorized } from "./api.js";
import { dictationButton } from "./dictate.js";
import { clearFieldError, fieldError, h } from "./dom.js";
import { hooks } from "./state.js";

const REFERENCE = /attachments\/([0-9a-f]{16}\.(?:png|jpg|gif|webp))/g;
const TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

export const attachmentUrl = (name) => `/api/attachments/${name}`;

function base64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function insertAtCursor(field, text) {
  const start = field.selectionStart ?? field.value.length;
  const end = field.selectionEnd ?? start;
  const before = field.value.slice(0, start);
  const lead = before && !before.endsWith("\n") ? "\n" : "";
  field.value = `${before}${lead}${text}\n${field.value.slice(end)}`;
  const cursor = start + lead.length + text.length + 1;
  field.setSelectionRange(cursor, cursor);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

async function upload(field, files) {
  const images = [...files].filter((file) => TYPES.includes(file.type));
  if (images.length === 0) return false;
  const failed = [];
  clearFieldError(field);
  for (const file of images) {
    try {
      const { ref } = await api("/attachments", { data: await base64(file) });
      const label = (file.name || "image").replace(/[[\]()\n]/g, "").replace(/\.\w+$/, "") || "image";
      insertAtCursor(field, `![${label}](${ref})`);
    } catch (error) {
      if (error instanceof Unauthorized) hooks.login();
      else failed.push(`${file.name || "image"}: ${error.message}`);
    }
  }
  if (failed.length) fieldError(field, failed.join("; "));
  return true;
}

function thumbs(field, strip) {
  const names = [...new Set([...field.value.matchAll(REFERENCE)].map((match) => match[1]))];
  strip.replaceChildren(...names.map((name) =>
    h("a", { href: attachmentUrl(name), target: "_blank", rel: "noopener", title: name }, h("img", { src: attachmentUrl(name), alt: name, loading: "lazy" }))));
}

// A textarea that takes images, with thumbnails of the images it refers to.
export function imageField({ hint, ...attrs } = {}) {
  const strip = h("div", { class: "thumbs" });
  const field = h("textarea", {
    ...attrs,
    oninput: () => thumbs(field, strip),
    ondragover: (event) => {
      if (![...event.dataTransfer.types].includes("Files")) return;
      event.preventDefault();
      wrap.classList.add("over");
    },
    ondragleave: () => wrap.classList.remove("over"),
    ondrop: (event) => {
      wrap.classList.remove("over");
      if (!event.dataTransfer.files.length) return;
      event.preventDefault();
      upload(field, event.dataTransfer.files);
    },
    onpaste: (event) => {
      const files = [...(event.clipboardData?.items ?? [])].filter((item) => item.kind === "file").map((item) => item.getAsFile()).filter(Boolean);
      if (files.some((file) => TYPES.includes(file.type))) {
        event.preventDefault();
        upload(field, files);
      }
    },
  });
  const mic = dictationButton(field);
  const wrap = h("div", { class: "dropzone" }, field, mic?.button, strip, mic?.hint,
    h("div", { class: "hint" }, hint ?? "Drop or paste images (PNG, JPEG, GIF, WebP) to attach them. Agents open them as files."));
  // The page may restore a kept draft into the field after it is built.
  setTimeout(() => thumbs(field, strip), 0);
  return wrap;
}
