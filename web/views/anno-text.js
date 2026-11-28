// How a plan splits into blocks, and how comment boxes become the change
// request. The quoting rule lives here; the select-to-comment interaction does not.

export const flat = (text) => text.replace(/\s+/g, " ").trim();

// The top-level blocks of a plan, split the way prose() draws them: a
// heading, a paragraph, one list item, or a code block (a diagram keeps its
// ```mermaid fence). `source` redraws the block on its own; `text` is the
// block the note is tied to.
export function planBlocks(markdown) {
  const lines = String(markdown ?? "").split("\n");
  const blocks = [];
  let paragraph = [];
  const flush = () => {
    if (paragraph.length) blocks.push({ kind: "paragraph", source: paragraph.join("\n"), text: paragraph.join(" ") });
    paragraph = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim().startsWith("```")) {
      flush();
      const code = [];
      for (index += 1; index < lines.length && !lines[index].trim().startsWith("```"); index += 1) code.push(lines[index]);
      blocks.push({ kind: "code", source: [line.trim(), ...code, "```"].join("\n"), text: code.join("\n") });
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      blocks.push({ kind: "heading", source: line, text: heading[2] });
    } else if (bullet) {
      flush();
      blocks.push({ kind: "item", source: `- ${bullet[1]}`, text: bullet[1] });
    } else if (!line.trim()) flush();
    else paragraph.push(line.trim());
  }
  flush();
  return blocks;
}

// Notes that still match a block, in plan order. A note is
// { index, blockText, start, quote, comment }. It belongs to the
// block at that place with that text, so an edited plan drops it until the
// same block text is back. `quote` is the rendered phrase the reviewer selected.
export function annotations(blocks, notes) {
  const list = [];
  blocks.forEach((block, index) => {
    const matched = [...notes.values()]
      .filter((note) => note.index === index && note.blockText === block.text && note.comment.trim())
      .sort((a, b) => a.start - b.start);
    for (const note of matched) list.push({ text: flat(note.quote), comment: note.comment.trim() });
  });
  return list;
}

// The change request: one line per comment, then the free text
// under "Other feedback:". Free text alone is sent as it was typed.
export function toText(list, free = "") {
  const lines = list.filter((note) => note.comment)
    .map((note) => `- Comment on "${note.text}": ${note.comment.replace(/\n/g, "\n  ")}`);
  if (!lines.length) return free;
  return free.trim() ? `${lines.join("\n")}\n\nOther feedback:\n${free.trim()}` : lines.join("\n");
}
