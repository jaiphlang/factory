// Voice dictation for a text field, using the browser's own speech
// recognition. Nothing is sent to our server; browsers without it get no button.

import { h } from "./dom.js";

// The field's text after inserting a dictated phrase over the selection.
export function spliceTranscript(value, start, end, transcript) {
  const text = transcript.trim();
  const before = value.slice(0, start);
  const lead = before && !/\s$/.test(before) ? " " : "";
  const inserted = `${lead}${text}`;
  return { value: `${before}${inserted}${value.slice(end)}`, cursor: start + inserted.length };
}

const LISTENING = "Listening… click the mic to stop";
const ERRORS = {
  "not-allowed": "Microphone access is blocked.",
  "service-not-allowed": "Microphone access is blocked.",
  "no-speech": "No speech heard.",
  "audio-capture": "No microphone found.",
  network: "Speech service unreachable. Check your connection.",
};

// A mic toggle for the field, or null when the browser cannot recognise speech.
export function dictationButton(field) {
  const Recognition = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
  if (!Recognition) return null;
  let recognition = null;
  const button = h("button", { type: "button", class: "mic", "aria-label": "Dictate", "aria-pressed": "false", title: "Dictate" }, "🎤");
  const hint = h("span", { class: "hint", role: "status" });
  const label = (text) => { button.setAttribute("aria-label", text); button.title = text; };
  const stop = (note = "") => {
    const active = recognition;
    recognition = null;
    hint.textContent = typeof note === "string" ? note : "";
    label("Dictate");
    button.setAttribute("aria-pressed", "false");
    button.classList.remove("listening");
    try { active?.stop(); } catch { /* already stopped */ }
  };
  button.addEventListener("click", () => {
    if (recognition) return stop();
    const next = new Recognition();
    next.continuous = true;
    next.interimResults = true;
    next.lang = document.documentElement.lang || navigator.language;
    next.onresult = (event) => {
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        if (!event.results[i].isFinal) {
          interim += event.results[i][0].transcript;
          continue;
        }
        const start = field.selectionStart ?? field.value.length;
        const end = field.selectionEnd ?? start;
        const spliced = spliceTranscript(field.value, start, end, event.results[i][0].transcript);
        field.value = spliced.value;
        field.setSelectionRange(spliced.cursor, spliced.cursor);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }
      if (recognition === next) hint.textContent = interim.trim() ? `Hearing: ${interim.trim()}` : LISTENING;
    };
    next.onerror = (event) => {
      if (recognition === next) stop(ERRORS[event.error] ?? `Dictation failed (${event.error}).`);
    };
    next.onend = () => { if (recognition === next) stop("Dictation stopped. Click the mic to resume."); };
    recognition = next;
    button.setAttribute("aria-pressed", "true");
    button.classList.add("listening");
    label("Stop dictation");
    hint.textContent = LISTENING;
    try { next.start(); } catch { stop("Dictation could not start."); }
  });
  // Stop listening when the field leaves the page or its form is sent.
  field.form?.addEventListener("submit", () => stop());
  return { button, hint, stop };
}
