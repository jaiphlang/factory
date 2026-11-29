// Colour theme and page background on Settings.

import { ANGLES, currentTheme, resetBackground, saveBackground, savedBackground } from "../lib/background.js";
import { h, toast } from "../lib/dom.js";
import { toggleTheme } from "./chrome.js";
import { imageControl, select } from "./parts.js";

// Client-side only, kept in this browser.
// The defaults are the stylesheet's uchu gradient (--bg-from, --bg-to) as hex, which a colour input needs:
// light uchu gray 1 to gray 5, dark uchu yin 9 to yin 8.
const DEFAULT_BACKGROUND = {
  light: { from: "#f0f0f2", to: "#bfc0c1", angle: 135 },
  dark: { from: "#202225", to: "#383b3d", angle: 135 },
};

export function appearancePanel(gate) {
  const theme = currentTheme();
  const fallback = DEFAULT_BACKGROUND[theme];
  const current = savedBackground(theme) ?? fallback;
  const preview = h("div", { class: "preview", "aria-hidden": "true" });
  const from = h("input", { type: "color", value: current.from, "aria-label": "Start colour" });
  const to = h("input", { type: "color", value: current.to, "aria-label": "End colour" });
  const angles = ANGLES.includes(current.angle) ? ANGLES : [...ANGLES, current.angle];
  const angle = select(String(current.angle), angles.map((n) => [String(n), `${n}°`]), () => change());
  const paintPreview = () => preview.style.setProperty("background", `linear-gradient(${angle.value}deg, ${from.value}, ${to.value})`);
  const change = () => {
    saveBackground({ from: from.value, to: to.value, angle: Number(angle.value) }, theme);
    paintPreview();
    toast("Saved");
  };
  from.addEventListener("input", change);
  to.addEventListener("input", change);
  paintPreview();
  return h("section", { class: "panel" },
    h("details", { class: "more" }, h("summary", {}, `Appearance (${theme})`),
      gate("Theme", select(theme, [["light", "Light"], ["dark", "Dark"]], (value) => {
        toggleTheme(value);
        toast("Saved");
      })),
      gate("Background start", from), gate("Background end", to), gate("Angle", angle), preview,
      imageControl(gate),
      h("button", { class: "small", onclick: () => {
        resetBackground(theme);
        from.value = fallback.from; to.value = fallback.to; angle.value = String(fallback.angle);
        paintPreview();
        toast("Saved");
      } }, "Reset to default")));
}
