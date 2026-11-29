// The locked design (docs/visual-guide.md): the tokens and rules that make
// up tags, phase circles, the line legend, decision cards and buttons, in
// a stable text form. test/design-lock.test.mjs compares it with
// test/fixtures/design-lock.txt; scripts/design-lock.mjs rewrites that file
// when a design change is approved.

const TOKEN = /^\s*--(chip|phase|btn|ship|danger|score|notice)-[a-z0-9-]*:/;
const RULE = /(^|[\s,])(\.notice\b|\.chip\b|\.station\b|\.dots i|\.line-legend|\.decision\b|button\.btn-|textarea\.edge-|\.dot\b|@keyframes (pulse|pulse-fill|chip-dot)\b)/;

function block(css, re) {
  const m = css.match(re);
  return m ? m[1] : "";
}

export function designLock(css) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out = [];
  for (const [name, re] of [["light", /:root \{([\s\S]*?)\n\}/], ["dark", /\[data-theme="dark"\] \{([\s\S]*?)\n\}/]]) {
    out.push(`# tokens, ${name}`);
    for (const line of block(clean, re).split("\n")) if (TOKEN.test(line)) out.push(line.trim());
  }
  out.push("# rules");
  const body = clean.replace(/:root \{[\s\S]*?\n\}/, "").replace(/\[data-theme="dark"\] \{[\s\S]*?\n\}/, "");
  let depth = 0, start = 0;
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] === "{") { if (depth === 0) start = body.lastIndexOf("}", i) + 1; depth += 1; }
    else if (body[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        const rule = body.slice(start, i + 1).trim();
        const selector = rule.slice(0, rule.indexOf("{"));
        if (RULE.test(selector)) out.push(rule.replace(/\s+/g, " "));
      }
    }
  }
  return `${out.join("\n")}\n`;
}
