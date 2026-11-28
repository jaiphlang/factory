// Applies the saved or system colour theme before the page paints, so there
// is no flash. Loaded as a plain script in <head>; the toggle lives in Settings.
(function () {
  var saved = null;
  try {
    saved = localStorage.getItem("jaiph-theme");
  } catch (error) {
    // Storage can be blocked; the system preference is used.
  }
  var theme = saved || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  if (theme === "dark") document.documentElement.setAttribute("data-theme", "dark");
})();

// The saved page gradient (see lib/background.js, which writes it).
(function () {
  try {
    var dark = document.documentElement.getAttribute("data-theme") === "dark";
    var bg = JSON.parse(localStorage.getItem(dark ? "jaiph-background-dark" : "jaiph-background"));
    var color = /^#[0-9a-fA-F]{6}$/;
    if (!bg || !color.test(bg.from) || !color.test(bg.to) || typeof bg.angle !== "number" || bg.angle < 0 || bg.angle > 360) return;
    var style = document.documentElement.style;
    style.setProperty("--bg-from", bg.from);
    style.setProperty("--bg-to", bg.to);
    style.setProperty("--bg-angle", bg.angle + "deg");
  } catch (error) {
    // Nothing saved, or storage is blocked or invalid; the default gradient shows.
  }
})();

// The saved page image (see lib/background-image.js, which writes it).
(function () {
  try {
    var image = localStorage.getItem("jaiph-background-image");
    if (!/^data:image\/jpeg;base64,[A-Za-z0-9+\/]+=*$/.test(image)) return;
    document.documentElement.style.setProperty("--bg-image", 'url("' + image + '")');
    document.documentElement.setAttribute("data-bg-image", "");
    var modes = { fill: ["cover", "no-repeat"], fit: ["contain", "no-repeat"], stretch: ["100% 100%", "no-repeat"], mosaic: ["auto", "repeat"], center: ["auto", "no-repeat"] };
    var mode = localStorage.getItem("jaiph-background-image-mode");
    var layout = modes[Object.prototype.hasOwnProperty.call(modes, mode) ? mode : "fill"];
    document.documentElement.style.setProperty("--bg-size", layout[0]);
    document.documentElement.style.setProperty("--bg-repeat", layout[1]);
  } catch (error) {
    // Nothing saved, or storage is blocked; the gradient shows.
  }
})();
