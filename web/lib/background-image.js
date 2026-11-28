// A picture the person chose as the page background, kept in this browser
// only (one value for both themes). It is downscaled and re-encoded as a JPEG
// data URL so it fits in localStorage. theme.js repeats the read side so the
// page paints without a flash.

export const IMAGE_KEY = "jaiph-background-image";
export const MODE_KEY = "jaiph-background-image-mode";
// How the picture is laid out: CSS background-size and background-repeat. theme.js repeats this table.
export const MODES = {
  fill: { label: "Fill", size: "cover", repeat: "no-repeat" },
  fit: { label: "Fit", size: "contain", repeat: "no-repeat" },
  stretch: { label: "Stretch", size: "100% 100%", repeat: "no-repeat" },
  mosaic: { label: "Mosaic", size: "auto", repeat: "repeat" },
  center: { label: "Center", size: "auto", repeat: "no-repeat" },
};
export const DEFAULT_MODE = "fill";

export const validMode = (value) => (typeof value === "string" && Object.hasOwn(MODES, value) ? value : DEFAULT_MODE);

export function applyMode(value, root = document.documentElement) {
  const mode = MODES[validMode(value)];
  root.style.setProperty("--bg-size", mode.size);
  root.style.setProperty("--bg-repeat", mode.repeat);
}

export function saveMode(value, storage = localStorage) {
  const mode = validMode(value);
  try { storage.setItem(MODE_KEY, mode); } catch (error) { /* Applied for this visit only. */ }
  applyMode(mode);
}

export function savedMode(storage = localStorage) {
  try { return validMode(storage.getItem(MODE_KEY)); } catch (error) { return DEFAULT_MODE; }
}

export const MAX_FILE_BYTES = 15 * 1024 * 1024;
export const MAX_WIDTH = 1920;
export const MAX_HEIGHT = 1080;
export const QUALITY = 0.82;

const DATA_URL = /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/;

// An error message for a file that cannot be used, else null.
export function rejectFile(file) {
  if (!file || typeof file.type !== "string" || !file.type.startsWith("image/")) return "Choose an image file.";
  if (file.size > MAX_FILE_BYTES) return `The image is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`;
  return null;
}

// The size an image of width x height is drawn at: shrunk to fit the screen-sized box, never enlarged.
export function fitSize(width, height) {
  const scale = Math.min(1, MAX_WIDTH / width, MAX_HEIGHT / height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

// Draws the file into a canvas and returns a JPEG data URL. `decode` and
// `draw` are replaceable for tests.
export async function encodeImage(file, decode = (blob) => createImageBitmap(blob), draw = drawJpeg) {
  const problem = rejectFile(file);
  if (problem) throw new Error(problem);
  let bitmap;
  try { bitmap = await decode(file); } catch (error) { throw new Error("That file could not be read as an image."); }
  try {
    const { width, height } = fitSize(bitmap.width, bitmap.height);
    return draw(bitmap, width, height);
  } finally {
    bitmap.close?.();
  }
}

function drawJpeg(bitmap, width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d").drawImage(bitmap, 0, 0, width, height);
  return canvas.toDataURL("image/jpeg", QUALITY);
}

export const validImage = (value) => (typeof value === "string" && DATA_URL.test(value) ? value : null);

export function applyImage(value, root = document.documentElement) {
  const image = validImage(value);
  if (image) {
    root.style.setProperty("--bg-image", `url("${image}")`);
    root.setAttribute("data-bg-image", "");
  } else {
    root.style.removeProperty("--bg-image");
    root.removeAttribute("data-bg-image");
  }
}

// Stores and applies the image. Throws, leaving the current background, when it cannot be stored.
export function saveImage(value, storage = localStorage) {
  const image = validImage(value);
  if (!image) throw new Error("That image could not be used.");
  try { storage.setItem(IMAGE_KEY, image); } catch (error) { throw new Error("The image is too large to keep in this browser."); }
  applyImage(image);
}

export function clearImage(storage = localStorage) {
  applyImage(null);
  applyMode(DEFAULT_MODE);
  try { storage.removeItem(IMAGE_KEY); storage.removeItem(MODE_KEY); } catch (error) { /* Nothing was saved. */ }
}

export function savedImage(storage = localStorage) {
  try { return validImage(storage.getItem(IMAGE_KEY)); } catch (error) { return null; }
}
