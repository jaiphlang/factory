// Applies the saved or system colour theme before the page paints, so there
// is no flash. Loaded as a plain script in <head>; the toggle lives in app.js.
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
