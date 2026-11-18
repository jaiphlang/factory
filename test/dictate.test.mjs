// Voice dictation: the transcript is inserted at the caret, and browsers
// without speech recognition get no button.

import assert from "node:assert/strict";
import { test } from "node:test";

import { dictationButton, spliceTranscript } from "../web/lib/dictate.js";

test("a transcript goes at the caret with a space when needed", () => {
  assert.deepEqual(spliceTranscript("", 0, 0, " hello "), { value: "hello", cursor: 5 });
  assert.deepEqual(spliceTranscript("fix the", 7, 7, "login bug"), { value: "fix the login bug", cursor: 17 });
  assert.deepEqual(spliceTranscript("a\n", 2, 2, "b"), { value: "a\nb", cursor: 3 });
  assert.deepEqual(spliceTranscript("one XX two", 4, 6, "and"), { value: "one and two", cursor: 7 });
});

test("there is no mic without speech recognition", () => {
  delete globalThis.SpeechRecognition;
  delete globalThis.webkitSpeechRecognition;
  assert.equal(dictationButton({}), null);
});
