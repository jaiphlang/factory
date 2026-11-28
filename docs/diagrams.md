# Diagrams

**Summary.** Agents can explain a goal, a plan or a flow with a Mermaid diagram, and the issue page draws it. Any ` ```mermaid ` fenced block in rendered text becomes a picture: triage summaries and questions, plans (also in plan review), and the conversation. The library is vendored and served by the control plane, so no CDN and no npm package is involved. Agent text is untrusted, so Mermaid runs at its strict level and its output is shown as an image that cannot run anything. This page owns those rules.

## What you see

- A block whose opening fence is ` ```mermaid ` is drawn as a diagram at its own size, never wider than the text. Its source is under **Source**, one click away. Other fenced blocks stay code.
- Zoom in, zoom out and **Fit** change its size (a quarter to four times). Zooming in also makes the box taller in step with the zoom, so the drawing shows without scrolling; zooming out shrinks it back, never below its height at fit size. Dragging pans once it is zoomed; Ctrl or Cmd with the wheel also zooms, and the wheel alone still scrolls the page.
- A diagram that does not parse shows its source as a code block with a one-line error (`Diagram not drawn: Parse error on line 2`). The rest of the page renders as usual.
- Diagrams follow the light and dark theme. Switching the theme draws them again.
- A plan with a diagram still reads as plain Markdown wherever it is not drawn. Triage's prompt asks for small diagrams (about 12 nodes) and words that make sense on their own.
- Margin notes in plan review work on the text around a diagram as on any other block. A diagram is one block.

## Loading

The UI loads `/vendor/mermaid.min.js` only when a page contains a mermaid block, or a workflow graph on the Flows and Runs pages. A page without one never fetches it. The control plane serves the file from `web/vendor/`. The page's Content-Security-Policy allows scripts from the factory's own origin only.

| | |
|---|---|
| Library | [Mermaid](https://mermaid.js.org) 11.17.2, `dist/mermaid.min.js` from the npm package |
| Licence | MIT, copied next to it as `web/vendor/mermaid.LICENSE` |
| SHA-256 | `581ed7d74bd9048d0e3a91363927d72ef22942d7722546b27f7cc29e35390eb8` |

To move to another version, set `VERSION` and `SHA256` in `bin/vendor-mermaid`, run `npm run vendor`, and update this table. The script fetches the package with `npm pack`, refuses a file whose hash differs, and copies the build and the licence. Only that script uses npm; the control plane still has no dependencies. A test checks that the vendored file matches the pinned hash.

## Security

A diagram's source comes from an agent, and through it from whoever wrote the issue. It is handled like this (`web/lib/diagram.js`):

- **Strict mode.** Mermaid runs with `securityLevel: "strict"`: labels are sanitised and `click` handlers and links are off.
- **No HTML labels.** `htmlLabels` is off, so labels are plain SVG text, not HTML in a `foreignObject`.
- **Locked settings.** A diagram's own `%%{init}%%` directive or front matter cannot change the security level, HTML labels, the theme, theme CSS or the sanitiser settings.
- **An image, not markup.** The SVG Mermaid returns is shown as an `<img>` with a `data:` URL. An image never runs scripts or event handlers and loads nothing else, so even a label that got past Mermaid's sanitiser stays inert. The SVG is never parsed into the page. Zoom and pan scale that image with CSS.
- **Source as text.** Until the diagram is drawn, and when it fails, the source is a text node in a code block. It is never evaluated as anything but Mermaid syntax.

The workflow graphs on the Flows and Runs pages use the same loader with the same strict level. They are drawn from the repository's own `.jh` files, not agent text, so they are inserted as inline SVG to allow zooming.
