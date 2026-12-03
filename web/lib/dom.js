// The DOM kit. Every piece of text that comes from an issue, an agent, or a
// run is inserted as a text node; nothing from the API is parsed as HTML.

export function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === false || value === null || value === undefined) continue;
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "class") node.className = value;
    else if (key === "value") node.value = value;
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

// An inline SVG icon from path data (24 x 24 viewBox, stroked in the text colour).
export function icon(...paths) {
  const ns = "http://www.w3.org/2000/svg";
  const node = document.createElementNS(ns, "svg");
  for (const [key, value] of Object.entries({ viewBox: "0 0 24 24", class: "icon", "aria-hidden": "true", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round" })) node.setAttribute(key, value);
  for (const d of paths) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    node.append(path);
  }
  return node;
}

// Confirmations that need no action. Errors go inline (fieldError) or in a banner.
// `link` ({ text, href, after? }) adds a clickable link after the message, optional
// plain text after the link (never HTML), and keeps the toast up longer.
export function toast(message, bad = false, link = null) {
  const node = document.getElementById("toast");
  node.textContent = message;
  if (link) {
    node.append(document.createTextNode(" "), h("a", { href: link.href }, link.text));
    if (link.after) {
      const rest = h("span", { class: "toast-title" });
      rest.textContent = link.after;
      node.append(document.createTextNode(" "), rest);
    }
  }
  node.className = `show${bad ? " bad" : ""}${link ? " link" : ""}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (node.className = ""), bad ? 7000 : link ? 5000 : 2500);
}

// A persistent error under a field: it stays until the user edits the field
// or retries, and it is announced. Returns a function that clears it.
export function fieldError(target, message) {
  clearFieldError(target);
  const node = h("div", { class: "field-error", role: "alert", id: `err-${++fieldError.count}` }, message);
  target.after(node);
  target.setAttribute("aria-invalid", "true");
  target.setAttribute("aria-describedby", node.id);
  target.addEventListener("input", () => clearFieldError(target), { once: true });
  return () => clearFieldError(target);
}
fieldError.count = 0;

export function clearFieldError(target) {
  const next = target.nextElementSibling;
  if (next?.classList.contains("field-error")) next.remove();
  target.removeAttribute("aria-invalid");
  target.removeAttribute("aria-describedby");
}

// A page-level message that persists until the cause is gone.
export const banner = (message, bad = false) => notice(bad ? "error" : "info", message);

// The one notice: a box coloured by severity (error stops work, warning needs
// a look, info is neutral), never a phase colour. Its text stays on one line,
// cut with an ellipsis; clicking the text shows it in full. Buttons and
// details sit after the text and keep working.
//
// `severity` is a name, or { severity, at, kind, holds }. `at` (an ISO time)
// is when it was posted; without it the time the same message was first drawn
// stands in. Every notice ends in a relative time ("12 min ago", the exact time
// as its title) and records it as `postedAt` (ms) for placeNotices. An info
// `event` is gone after NOTICE_EXPIRY_MS unless `holds` says its condition is
// still true; errors, warnings and a `condition` stay while the caller draws
// them. Returns null for an expired event.
export const NOTICE_EXPIRY_MS = 10 * 60000;
const NOTICE_TAIL = new Set(["button", "details"]);
const pad = (n) => String(n).padStart(2, "0");

// "2026-11-29 06:49", in local time.
export const exactTime = (iso) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export function relative(iso) {
  const minutes = Math.floor((Date.now() - Date.parse(iso)) / 60000);
  if (minutes < 1) return "just now";
  return minutes < 60 ? `${minutes} min ago` : `${Math.floor(minutes / 60)} h ago`;
}

// When the shown event notices expire; paint() redraws once one has.
const expiries = [];
export const noticeClock = {
  due: () => expiries.filter((time) => time <= Date.now()).length,
  reset: () => { expiries.length = 0; },
};

// When a notice without a time was first drawn, by its level and text.
const firstSeen = new Map();
function seenAt(key) {
  if (!firstSeen.has(key)) {
    if (firstSeen.size >= 200) firstSeen.delete(firstSeen.keys().next().value);
    firstSeen.set(key, new Date(Date.now()).toISOString());
  }
  return firstSeen.get(key);
}

export function notice(severity, ...children) {
  const { severity: name, at: given, kind = "event", holds = false } = typeof severity === "object" ? severity : { severity };
  const level = ["error", "warning", "info"].includes(name) ? name : "info";
  const stamped = given && Number.isFinite(Date.parse(given));
  if (stamped && kind === "event" && level === "info" && !holds) {
    if (Date.now() - Date.parse(given) > NOTICE_EXPIRY_MS) return null;
    expiries.push(Date.parse(given) + NOTICE_EXPIRY_MS + 1);
  }
  const flat = children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false);
  const tail = flat.filter((child) => NOTICE_TAIL.has(String(child?.tagName ?? child?.tag ?? "").toLowerCase()));
  const text = flat.filter((child) => !tail.includes(child));
  if (!text.some((child) => typeof child === "object" || String(child).trim())) text.push("Something needs your attention, but no details were given.");
  const box = h("div", { class: `notice notice-${level}`, role: "status" });
  const line = h("span", { class: "notice-text", title: "Show the whole message", onclick: () => box.classList.toggle("open") }, ...text);
  const at = stamped ? given : seenAt(`${level}:${line.textContent}`);
  line.append(h("span", { class: "notice-time muted", title: exactTime(at) }, " ", h("time", { datetime: at, "data-live": "relative" }, relative(at))));
  box.postedAt = Date.parse(at);
  box.append(line, ...tail);
  return box;
}

// What is missing, in one line, and the next action if there is one.
export const emptyState = (message, action = null) =>
  h("div", { class: "empty" }, message, action ? h("div", { class: "action" }, action) : null);

// A failure the workflows put in one sentence for a human (the load check in
// flows/steps/land.jh): that sentence, with the full text behind Details. Any other
// failure is shown as it is.
const PLAIN_REASON = /The workflows would not load in the workers: [^\n]+/;
export function failureText(text) {
  const reason = PLAIN_REASON.exec(text ?? "")?.[0];
  const out = h("pre", { class: "out" }, text);
  return reason ? [h("p", {}, reason), h("details", {}, h("summary", {}, "Details"), out)] : [out];
}

// The one page-level error, { message, refresh }: it stays until it is
// dismissed or the next action starts. A failed refresh marks it so a later
// successful poll can remove it without dismissing an action error. It is
// drawn with the page's other notices (banners() in views/chrome.js); a
// page that draws none shows it above the page instead (#page-error).
let pageNote = null;

// Set by app.js: draws the page again from cached answers, so the notices
// pick up a new or cleared error without asking the server, then places the
// error (placePageError). Without a page to draw, it only places it.
export const pageNotes = { repaint: () => placePageError() };

export function pageErrorNotice() {
  if (!pageNote) return null;
  const line = notice("error", pageNote.message, " ", h("button", { class: "link", onclick: clearPageError }, "Dismiss"));
  line.setAttribute("data-page-error", "true");
  if (pageNote.refresh) line.setAttribute("data-refresh-error", "true");
  return line;
}

// Shows the error above the page only when the page did not draw it.
export function placePageError() {
  const slot = document.getElementById("page-error");
  if (!slot) return;
  const drawn = pageNote && document.getElementById("view")?.querySelector?.("[data-page-error]");
  slot.replaceChildren(...(pageNote && !drawn ? [pageErrorNotice()] : []));
}

// The repaint places a new error once the page is drawn: placing it first
// would show it above a page that is about to draw it among its notices.
// A cleared error leaves the slot at once.
function pageNoteChanged() {
  for (const old of document.getElementById("view")?.querySelectorAll?.("[data-page-error]") ?? []) old.remove();
  if (!pageNote) placePageError();
  pageNotes.repaint();
}

export function pageError(message, refresh = false) {
  if (pageNote?.message === message && pageNote.refresh === refresh) return;
  pageNote = { message, refresh };
  pageNoteChanged();
}

export function clearPageError() {
  if (!pageNote) return;
  pageNote = null;
  pageNoteChanged();
}

export function clearRefreshError() {
  if (!pageNote?.refresh) return;
  pageNote = null;
  pageNoteChanged();
}

// Attributes for one tab of a role=tablist: roving tabindex, and aria-controls
// naming the element that changes with the tab.
export const tabAttrs = (selected, panelId) => ({
  role: "tab", "aria-selected": String(selected), "aria-controls": panelId, tabindex: selected ? "0" : "-1",
});

// Keys for a tablist: arrows move focus only; Enter or Space activates the
// focused tab (a button would click anyway, a selected title would not).
export function tabKeys(event) {
  const tabs = event.currentTarget.querySelectorAll('[role="tab"]');
  const at = [...tabs].indexOf(event.target);
  const move = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
  if (move !== undefined && at >= 0) {
    event.preventDefault();
    [...tabs][(at + move + tabs.length) % tabs.length].focus();
  } else if (event.key === "Home" || event.key === "End") {
    event.preventDefault();
    [...tabs][event.key === "Home" ? 0 : tabs.length - 1]?.focus();
  } else if ((event.key === "Enter" || event.key === " ") && at >= 0) {
    event.preventDefault();
    event.target.click();
  }
}
