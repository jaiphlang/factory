// Resources: what agents draw on. Skills and related repositories are
// added here by later changes; for now the tab is a shell.

import { h } from "../lib/dom.js";
import { paint } from "../lib/state.js";
import { banners } from "./chrome.js";

export async function resourcesView() {
  paint([], () => [
    h("div", { class: "head" }, h("div", {}, h("h1", {}, "Resources"))),
    banners(),
    h("p", { class: "muted" }, "Skills are on their own page for now: ", h("a", { href: "#/skills" }, "open Skills"), "."),
  ]);
}
