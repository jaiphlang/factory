// A tiny line-at-a-time syntax highlighter for diffs. Every piece is a text
// node or a span built with h(); nothing from a patch is parsed as HTML.

import { h } from "./dom.js";

const words = (text) => new Set(text.split(" "));
const JS = words("async await break case catch class const continue default delete do else export extends finally for from function if import in instanceof let new of return static super switch this throw try typeof var void while yield true false null undefined interface type enum implements public private readonly");
const PY = words("and as assert async await break class continue def del elif else except finally for from global if import in is lambda None nonlocal not or pass raise return try while with yield True False self");
const SH = words("if then else elif fi for while do done case esac function in return local export echo exit true false");
const CSS = words("important inherit initial unset none auto");

const C_COMMENT = "//";
const LANGS = {
  js: { keywords: JS, line: C_COMMENT, quotes: "\"'`" },
  json: { keywords: words("true false null"), quotes: "\"" },
  css: { keywords: CSS, quotes: "\"'", block: true },
  html: { keywords: new Set(), quotes: "\"'", markup: true },
  md: { keywords: new Set(), quotes: "", line: null, heading: true },
  sh: { keywords: SH, line: "#", quotes: "\"'" },
  py: { keywords: PY, line: "#", quotes: "\"'" },
};
const EXTENSIONS = {
  js: "js", mjs: "js", cjs: "js", jsx: "js", ts: "js", tsx: "js", json: "json", css: "css",
  html: "html", htm: "html", md: "md", sh: "sh", bash: "sh", py: "py",
};

const span = (kind, text) => h("span", { class: `tok-${kind}` }, text);

// The nodes for one line of `text`, coloured by the language of `path`.
// Unknown languages come back as one plain string.
export function highlight(text, path = "") {
  const lang = LANGS[EXTENSIONS[/\.([A-Za-z0-9]+)$/.exec(path)?.[1].toLowerCase()]];
  if (!text) return [" "];
  if (!lang) return [text];
  if (lang.heading && /^#{1,6}\s/.test(text)) return [span("kw", text)];
  const out = [];
  let plain = "";
  const flush = () => {
    if (plain) out.push(plain);
    plain = "";
  };
  let i = 0;
  while (i < text.length) {
    const rest = text.slice(i);
    const c = text[i];
    let match;
    if ((lang.line && rest.startsWith(lang.line)) || (lang.block && rest.startsWith("/*")) || (lang.markup && rest.startsWith("<!--"))) {
      flush();
      out.push(span("com", rest));
      break;
    }
    if (lang.quotes.includes(c)) {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === "\\" ? 2 : 1;
      flush();
      out.push(span("str", text.slice(i, j + 1)));
      i = j + 1;
    } else if ((match = /^\d[\d_]*(\.\d+)?/.exec(rest)) && !/\w/.test(text[i - 1] ?? "")) {
      flush();
      out.push(span("num", match[0]));
      i += match[0].length;
    } else if ((match = /^[A-Za-z_$][\w$-]*/.exec(rest))) {
      if (lang.keywords.has(match[0])) {
        flush();
        out.push(span("kw", match[0]));
      } else plain += match[0];
      i += match[0].length;
    } else {
      plain += c;
      i += 1;
    }
  }
  flush();
  return out;
}
