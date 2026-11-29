// The design preview: ?static stops every animation, so a render (the pixel
// test, npm run design:check) is the same every time.
if (new URLSearchParams(location.search).has("static")) document.documentElement.classList.add("static-preview");
