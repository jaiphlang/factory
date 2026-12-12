// The file editor: a transparent textarea over a highlighted copy of its
// text, with line numbers and the lines a compile error points at.

import { h } from "../lib/dom.js";

// The image-taking text field, for the Flows page, which is at its import cap.
export { imageField } from "../lib/attach.js";

const KEYWORDS = new Set(["async", "catch", "channel", "config", "const", "def", "else", "export", "fail", "false", "for", "if", "import", "in",
  "log", "logerr", "logwarn", "match", "prompt", "recover", "return", "returns", "script", "send", "stdin", "true", "use", "as", "test", "mock", "expect_contain", "expect_equal"]);
const TEXT_FENCE = '"""';
const SCRIPT_FENCE = "'''";

// Splits a string token into text and ${interpolation} spans.
function interpolated(text, into) {
  for (const piece of text.split(/(\$\{[^}\n]*\})/)) {
    if (!piece) continue;
    into.append(piece.startsWith("${") ? h("span", { class: "tok-interp" }, piece) : piece);
  }
}

// A small Jaiph highlighter. It tracks the two multi-line constructs:
// triple-double-quote strings and triple-single-quote script bodies (which
// hold another language, so they are shown as one quiet block).
function highlight(source, marks) {
  const root = document.createDocumentFragment();
  let mode = "code";
  source.split("\n").forEach((line, index) => {
    const row = h("span", { class: `ln${marks.has(index + 1) ? " bad" : ""}` });
    let rest = line;
    const put = (cls, text) => {
      if (!text) return;
      if (cls === "tok-string") {
        const node = h("span", { class: cls });
        interpolated(text, node);
        row.append(node);
      } else row.append(cls ? h("span", { class: cls }, text) : text);
    };
    while (rest.length) {
      if (mode !== "code") {
        const fence = mode === "text" ? TEXT_FENCE : SCRIPT_FENCE;
        const cls = mode === "text" ? "tok-string" : "tok-script";
        const end = rest.indexOf(fence);
        if (end === -1) {
          put(cls, rest);
          rest = "";
        } else {
          put(cls, rest.slice(0, end));
          put("tok-fence", fence);
          rest = rest.slice(end + 3);
          mode = "code";
        }
        continue;
      }
      let match;
      if ((match = /^\s+/.exec(rest))) {
        put("", match[0]);
      } else if (rest.startsWith("#")) {
        put("tok-comment", rest);
        break;
      } else if (rest.startsWith(TEXT_FENCE)) {
        match = [TEXT_FENCE];
        put("tok-fence", TEXT_FENCE);
        mode = "text";
      } else if ((match = /^[A-Za-z0-9_]*'''/.exec(rest))) {
        put("tok-fence", match[0]);
        mode = "script";
      } else if ((match = /^"(?:[^"\\]|\\.)*"?/.exec(rest))) {
        put("tok-string", match[0]);
      } else if ((match = /^[A-Za-z0-9_]*'[^']*'/.exec(rest))) {
        put("tok-script", match[0]);
      } else if ((match = /^\/(?:[^/\\]|\\.)+\/(?=\s*(=>|\{|$))/.exec(rest))) {
        put("tok-regex", match[0]);
      } else if ((match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest))) {
        const word = match[0];
        const before = row.textContent.trimEnd();
        if (KEYWORDS.has(word)) put("tok-keyword", word);
        else if (/(^|\s)(def|script)$/.test(before)) put("tok-name", word);
        else if (/^\s*\(/.test(rest.slice(word.length))) put("tok-call", word);
        else put("", word);
      } else {
        match = [rest[0]];
        put("", rest[0]);
      }
      rest = rest.slice(match[0].length);
    }
    row.append("\n");
    root.append(row);
  });
  return root;
}

function plainLines(source, marks) {
  const root = document.createDocumentFragment();
  source.split("\n").forEach((line, index) => root.append(h("span", { class: `ln${marks.has(index + 1) ? " bad" : ""}` }, `${line}\n`)));
  return root;
}

// The editor is a transparent textarea over a highlighted copy of its text.
export function editor(file) {
  const jaiph = file.path.endsWith(".jh");
  const gutter = h("pre", { class: "gutter", "aria-hidden": "true" });
  const layer = h("pre", { class: "layer", "aria-hidden": "true" });
  const input = h("textarea", { spellcheck: "false", autocapitalize: "off", autocomplete: "off", wrap: "off", "aria-label": `Contents of ${file.path}` });
  input.value = file.draft;
  const repaint = () => {
    const marks = new Map((file.diagnostics ?? []).filter((item) => item.here).map((item) => [item.line, item.message]));
    const count = file.draft.split("\n").length;
    gutter.replaceChildren(...Array.from({ length: count }, (_, index) =>
      h("span", { class: marks.has(index + 1) ? "bad" : "", title: marks.get(index + 1) ?? null }, `${index + 1}\n`)));
    layer.replaceChildren(jaiph ? highlight(file.draft, marks) : plainLines(file.draft, marks));
  };
  file.repaint = repaint;
  input.addEventListener("input", () => {
    file.draft = input.value;
    repaint();
    file.onChange();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Tab" && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      input.setRangeText("  ", input.selectionStart, input.selectionEnd, "end");
      input.dispatchEvent(new Event("input"));
    } else if (event.key === "s" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      file.onSave();
    }
  });
  repaint();
  return h("div", { class: "editor" }, gutter, h("div", { class: "code" }, layer, input));
}
