// The Help page's assistant: ask a question about this factory, and the
// quick-tier agent answers from a snapshot of its issues and settings. It
// is read-only. The chat lives in this page only (never saved); the last
// turns go along with each question.

import { api, live, Unauthorized } from "../lib/api.js";
import { h } from "../lib/dom.js";
import { prose } from "../lib/format.js";
import { hooks } from "../lib/state.js";
import { commandButton } from "./parts.js";

const POLL_MS = 1500;
const POLL_TRIES = 240;
const HISTORY_TURNS = 6;

// Survives the page's redraws: the turns so far, the question in flight,
// and the last error.
const chat = { turns: [], pending: "", error: "" };
let parts = null;

export const assistantState = chat;
export const wait = { ms: POLL_MS };

function turn({ question, answer }) {
  return h("div", { class: "assistant-turn" },
    h("p", { class: "assistant-question" }, question),
    answer === undefined ? null : prose(answer));
}

// Redraws what changes while a question runs; the form stays put.
function update() {
  if (!parts) return;
  const { log, status, button } = parts;
  log.replaceChildren(...chat.turns.map(turn), ...(chat.pending ? [turn({ question: chat.pending })] : []));
  status.replaceChildren(...(chat.pending ? [h("span", { class: "muted" }, "Thinking…")] : chat.error ? [h("p", { class: "field-error" }, chat.error)] : []));
  button.disabled = Boolean(chat.pending);
}

async function answerOf(runId) {
  for (let tries = 0; tries < POLL_TRIES; tries += 1) {
    await new Promise((next) => setTimeout(next, wait.ms));
    const result = await live(`/assistant/${runId}`);
    if (result.state !== "running") return result;
  }
  return { state: "failed", error: "No answer after six minutes. Ask again." };
}

// Sends the question with the last turns. On failure the question goes back
// into the box, so nothing typed is lost.
export async function ask(input) {
  const question = input.value.trim();
  if (!question || chat.pending) return;
  chat.pending = question;
  chat.error = "";
  input.value = "";
  update();
  try {
    const history = chat.turns.slice(-HISTORY_TURNS);
    const { run_id: runId } = await api("/assistant", { question, history });
    const result = await answerOf(runId);
    if (result.state === "done") chat.turns.push({ question, answer: result.answer });
    else chat.error = result.error;
  } catch (error) {
    if (error instanceof Unauthorized) hooks.login();
    chat.error = error.message || "The assistant could not be reached. Ask again.";
  }
  // A redraw while waiting may have replaced the box.
  const box = parts?.input ?? input;
  if (chat.error && !box.value) box.value = question;
  chat.pending = "";
  update();
  // The cost hint shows the budget: let the page read it again.
  hooks.refresh(true);
}

export function assistantPanel(budget) {
  const input = h("textarea", { id: "assistant-question", name: "assistant-question", rows: 3, "data-keep": "assistant-question", maxlength: 2000, "aria-describedby": "assistant-status" });
  const button = commandButton({ type: "button", class: "primary", "data-primary": "", onclick: () => ask(input) }, "Ask", "primary");
  const log = h("div", { class: "assistant-log", role: "log", "aria-live": "polite" });
  const status = h("div", { class: "assistant-status", id: "assistant-status", role: "status" });
  parts = { input, log, status, button };
  update();
  const cost = budget ? ` Each question is one agent run: ${budget.used} of ${budget.limit} used in the last 24 hours.` : "";
  return h("section", { class: "panel assistant" },
    h("h2", {}, "Ask the factory"),
    h("p", { class: "muted hint" }, `Answers from the quick-tier agent, using current issues and settings. It cannot change anything.${cost}`),
    log,
    h("label", { for: "assistant-question", class: "field" }, "Question"),
    input,
    status,
    h("div", { class: "row actions" }, button));
}
