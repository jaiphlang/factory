// The score-band table on Settings: how landed and rejected issues turned
// out, so the thresholds can be set from data rather than guessed.

import { h } from "../lib/dom.js";

function needed(band) {
  const label = band.score == null ? "issues without scores" : `issues scored ${band.score}`;
  return `${label}: ${band.requested_changes} of ${band.issues} needed changes`;
}

function table(title, bands) {
  if (!bands.length) return null;
  return h("table", { class: "calibrate" },
    h("caption", {}, title),
    h("thead", {}, h("tr", {},
      h("th", {}, "Band"),
      h("th", { class: "num" }, "Check failed"),
      h("th", { class: "num" }, "Undone"))),
    h("tbody", {}, bands.map((band) => h("tr", {},
      h("td", {}, needed(band)),
      h("td", { class: "num" }, String(band.merge_check_failed)),
      h("td", { class: "num" }, String(band.reverted))))));
}

export function calibrationPanel(calibration) {
  if (!calibration) return null;
  const { confidence = [], quality = [], unscored, flagged = [] } = calibration;
  if (!confidence.length && !quality.length && !unscored?.issues && !flagged.length) return null;
  return h("div", { class: "calibrate-wrap" },
    h("p", { class: "muted hint gap-top" }, "Tune the thresholds from these bands"),
    table("Confidence", confidence),
    table("Quality", quality),
    unscored?.issues ? h("p", { class: "muted tight gap-top" }, needed(unscored)) : null,
    flagged.length
      ? h("p", { class: "gap-top" }, "Confidence 4+ above quality: ",
          flagged.flatMap((item, i) => [i ? ", " : null, h("a", {
            class: "id",
            href: `#/issue/${item.id}`,
            title: `confidence ${item.confidence}, quality ${item.quality}, safety ${item.safety}`,
          }, item.id)]))
      : null);
}
