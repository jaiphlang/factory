// The page background gradient: two colours and an angle, kept in the
// browser. theme.js repeats the read side so the page paints without a flash.

export const KEY = "jaiph-background";
export const ANGLES = [0, 45, 90, 135, 180];
const VARS = { from: "--bg-from", to: "--bg-to", angle: "--bg-angle" };

const isColor = (value) => typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);
const isAngle = (value) => typeof value === "number" && value >= 0 && value <= 360;

// The stored value if it is valid, else null.
export function validBackground(value) {
  return value && isColor(value.from) && isColor(value.to) && isAngle(value.angle) ? { from: value.from, to: value.to, angle: value.angle } : null;
}

export function applyBackground(value, root = document.documentElement) {
  const bg = validBackground(value);
  for (const [field, name] of Object.entries(VARS)) {
    if (bg) root.style.setProperty(name, field === "angle" ? `${bg.angle}deg` : bg[field]);
    else root.style.removeProperty(name);
  }
}

export function saveBackground(value) {
  applyBackground(value);
  try { localStorage.setItem(KEY, JSON.stringify(value)); } catch (error) { /* Storage can be blocked; the change lasts until reload. */ }
}

export function resetBackground() {
  applyBackground(null);
  try { localStorage.removeItem(KEY); } catch (error) { /* Nothing was saved. */ }
}

export function savedBackground(read = () => localStorage.getItem(KEY)) {
  try { return validBackground(JSON.parse(read())); } catch (error) { return null; }
}
