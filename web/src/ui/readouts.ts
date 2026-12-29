import "../styles/readouts.css";
import type { App, Mounted } from "../core/app.ts";
import type { GpsDecisions, MethodId, PathId, RunResult } from "../core/contract.ts";
import { GPS_STATUS, GRID_SIZE, GRID_STEP_US, METHODS } from "../core/contract.ts";
import { outsideClaim } from "../charts/model.ts";
import { nearestDecisionIndex, rejectionStreak } from "../metrics/metrics.ts";
import { el, svg } from "./dom.ts";
import { fixed, meters, seconds } from "./format.ts";
import { IDENTITY } from "./identity.ts";

/** At most about 15 updates a second, which is as fast as digits can be read. */
const UPDATE_MS = 66;
/** GPS is sent at 5 Hz. A longer gap means that a fix is missing. */
const GPS_PERIOD_S = 0.2;
const WHOLE_US = 1e6;

/** A line sample in the path's own dash pattern, so color is never the only cue. */
export function pathKey(id: PathId, color: string): SVGElement {
  const { dash } = IDENTITY[id];
  return svg(
    "svg",
    { class: "path-key", viewBox: "0 0 24 6", width: 24, height: 6, "aria-hidden": "true" },
    svg("path", { d: "M0 3h24", stroke: color, "stroke-width": 4, "stroke-dasharray": dash || null }),
  );
}

/** Enough digits that a value never appears to sit on the wrong side of the limit. */
function formatNis(nis: number, limit: number): string {
  if (nis >= 100) return nis.toFixed(0);
  const shownLimit = Number(limit.toFixed(2));
  for (let digits = 1; digits < 4; digits++) {
    const text = nis.toFixed(digits);
    if (!Number.isFinite(limit) || Number(text) > shownLimit === nis > limit) return text;
  }
  return nis.toFixed(4);
}

interface Decision {
  text: string;
  /** The gate it was compared with, for a rejected fix. */
  limit: string;
  /** When that fix arrived, and whether GPS has been missing since. */
  when: string;
  rejected: boolean;
  streak: string;
}

function readDecision(method: MethodId, gps: GpsDecisions, timeS: number): Decision {
  const i = nearestDecisionIndex(gps, timeS);
  if (method === "dr") return { text: "Not used", limit: "", when: "", rejected: false, streak: "n/a" };
  if (i < 0) return { text: "No GPS fix yet", limit: "", when: "", rejected: false, streak: "0" };
  const rejected = gps.status[i] === GPS_STATUS.REJECTED;
  const limit = method === "gated" ? gps.threshold[i]! : NaN;
  const nis = `NIS ${formatNis(gps.nis[i]!, limit)}`;
  const fixS = gps.tUs[i]! / WHOLE_US;
  const missing = timeS - fixS > GPS_PERIOD_S + 1e-6;
  return {
    text: `${rejected ? "Rejected" : "Accepted"}, ${nis}`,
    limit: rejected ? `limit ${limit.toFixed(2)}` : "",
    when: missing ? `at ${seconds(fixS)}, no fix since` : `at ${seconds(fixS)}`,
    rejected,
    streak: String(rejectionStreak(gps, i)),
  };
}

/** A text node that is only written when its text really changes. */
function slot(): { node: Text; set(text: string): void } {
  const node = document.createTextNode("");
  return {
    node,
    set(text) {
      if (node.data !== text) node.data = text;
    },
  };
}

const share = (part: number, seen: number) => (seen === 0 ? "none" : `${part} of ${seen}`);

/** Live numbers at the playhead and whole-run metrics. */
export function mountReadouts(root: HTMLElement, app: App): Mounted {
  const time = slot();
  const seed = slot();
  const rows = METHODS.map((id) => {
    const cells = {
      error: slot(),
      axis: slot(),
      truth: slot(),
      decision: slot(),
      limit: slot(),
      when: slot(),
      streak: slot(),
      rmse: slot(),
      final: slot(),
      clean: slot(),
      faulty: slot(),
    };
    const name = () =>
      el(
        "th",
        { scope: "row" },
        el("span", { class: "readouts-name" }, pathKey(id, IDENTITY[id].onPaper), IDENTITY[id].name),
      );
    const value = (cell: { node: Text }) => el("td", { class: "readouts-value" }, cell.node);
    const decision = el(
      "td",
      { class: "readouts-decision" },
      el("span", { class: "readouts-status" }, cells.decision.node),
      " ",
      el("span", { class: "readouts-status" }, cells.limit.node),
      " ",
      el("span", { class: "readouts-when" }, cells.when.node),
    );
    const dot = svg("circle", { r: 2.4 });
    const claim = el(
      "td",
      { class: "readouts-value readouts-claim", "data-state": "none" },
      svg(
        "svg",
        { viewBox: "0 0 24 16", width: 24, height: 16, "aria-hidden": "true" },
        svg("ellipse", { cx: 9, cy: 8, rx: 8, ry: 5, transform: "rotate(-24 9 8)" }),
        dot,
      ),
      cells.axis.node,
      el("span", { class: "readouts-truth" }, cells.truth.node),
    );
    return {
      id,
      cells,
      decision,
      claim,
      dot,
      now: el("tr", {}, name(), value(cells.error), claim),
      gps: el("tr", {}, name(), decision, value(cells.streak)),
      run: el("tr", {}, name(), value(cells.rmse), value(cells.final), value(cells.clean), value(cells.faulty)),
    };
  });

  const table = (kind: "now" | "gps" | "run", caption: string, columns: string[]) =>
    el(
      "table",
      { class: `readouts-table readouts-${kind}` },
      el("caption", { class: "visually-hidden" }, caption),
      el(
        "thead",
        {},
        el(
          "tr",
          {},
          el("th", { scope: "col" }, el("span", { class: "readouts-name" }, "Path")),
          ...columns.map((c) => el("th", { scope: "col" }, c)),
        ),
      ),
      el("tbody", {}, ...rows.map((row) => row[kind])),
    );

  const term = (name: string, text: string) => el("div", {}, el("dt", {}, name), el("dd", {}, text));
  const section = el(
    "section",
    { class: "readouts", "aria-label": "Readouts" },
    el(
      "div",
      { class: "readouts-grid" },
      el(
        "div",
        { class: "readouts-top" },
        el(
          "div",
          { class: "readouts-title" },
          el("h2", {}, "At ", el("span", { class: "readouts-time" }, time.node)),
          el("span", { class: "tag-live" }, "Live demo"),
        ),
      ),
      table("now", "Position error and reported uncertainty at the playhead", ["Error now", "95% semi-major axis"]),
      table("gps", "Last GPS decision at the playhead", ["Last GPS fix", "Rejected in a row"]),
      el(
        "div",
        { class: "readouts-whole" },
        el(
          "p",
          { class: "readouts-subtitle" },
          el("strong", {}, "Whole run"),
          el("span", { class: "muted" }, seed.node),
        ),
        table("run", "Metrics for the whole of this demo run", [
          "RMSE (m)",
          "Final error (m)",
          "Clean fixes rejected",
          "Faulty fixes accepted",
        ]),
      ),
    ),
    el(
      "details",
      { class: "readouts-help" },
      el("summary", {}, "Terms"),
      el(
        "dl",
        {},
        term("Error now", "Distance from the estimate to the true position."),
        term(
          "95% semi-major axis",
          "Half the length of the area where the filter expects the truth 95% of the time. Its own claim, which can be wrong.",
        ),
        term(
          "NIS",
          "Normalized innovation squared: how surprising a fix is to the filter. The gated EKF rejects fixes above its limit.",
        ),
        term("RMSE", "Root mean square position error over 60 s."),
        term(
          "Clean and faulty fixes",
          "The simulator moved the faulty ones. The filters are not told.",
        ),
      ),
    ),
  );
  root.append(section);

  // --------------------------------------------------------------- updates

  let shownResult: RunResult | null | undefined;
  let outside: Record<string, Uint8Array | null> = {};

  function renderRun(result: RunResult | null): void {
    outside = Object.fromEntries(
      METHODS.map((id) => [id, result && outsideClaim(result.recording.truth, result.methods[id].run)]),
    );
    seed.set(result ? `Seed ${result.recording.spec.seed}` : "");
    for (const { id, cells } of rows) {
      const metrics = result?.methods[id].metrics;
      cells.rmse.set(metrics ? fixed(metrics.positionRmseM) : "");
      cells.final.set(metrics ? fixed(metrics.finalPositionErrorM) : "");
      if (!metrics) {
        cells.clean.set("");
        cells.faulty.set("");
      } else if (id === "dr") {
        cells.clean.set("n/a");
        cells.faulty.set("n/a");
      } else {
        cells.clean.set(share(metrics.cleanRejected, metrics.cleanAccepted + metrics.cleanRejected));
        cells.faulty.set(share(metrics.faultAccepted, metrics.faultAccepted + metrics.faultRejected));
      }
    }
  }

  function render(): void {
    const state = app.store.get();
    const { result, timeS, followed } = state;
    // Grid sample at or before the playhead. The half absorbs rounding.
    const index = Math.min(GRID_SIZE - 1, Math.floor((timeS * WHOLE_US + 0.5) / GRID_STEP_US));
    time.set(`${fixed(timeS, 1)} s`);
    if (result !== shownResult) {
      shownResult = result;
      renderRun(result);
    }
    for (const { id, cells, decision, claim, dot, now, gps, run } of rows) {
      for (const row of [now, gps, run]) row.toggleAttribute("data-followed", id === followed);
      const method = result?.methods[id];
      if (!method) {
        for (const cell of [cells.error, cells.axis, cells.truth, cells.decision, cells.limit, cells.when, cells.streak]) cell.set("");
        claim.dataset.state = "none";
        continue;
      }
      const { majorAxisM, positionErrorM } = method.series;
      cells.error.set(meters(positionErrorM[index]));
      cells.axis.set(meters(majorAxisM?.[index]));
      const now95 = outside[id];
      const where = now95 ? (now95[index] === 1 ? "outside" : "inside") : "none";
      if (claim.dataset.state !== where) {
        claim.dataset.state = where;
        dot.setAttribute("transform", where === "outside" ? "translate(20.5 12)" : "translate(11.5 6)");
      }
      cells.truth.set(where === "none" ? "" : `Truth ${where}`);
      const last = readDecision(id, method.run.gps, timeS);
      cells.decision.set(last.text);
      cells.limit.set(last.limit);
      cells.when.set(last.when);
      cells.streak.set(last.streak);
      decision.toggleAttribute("data-rejected", last.rejected);
    }
  }

  let timer = 0;
  let renderedAt = 0;
  function renderNow(): void {
    timer = 0;
    renderedAt = performance.now();
    render();
  }
  const stop = app.store.subscribe(() => {
    if (timer) return;
    const wait = renderedAt + UPDATE_MS - performance.now();
    if (wait <= 0) renderNow();
    else timer = window.setTimeout(renderNow, wait);
  });
  renderNow();

  return {
    destroy() {
      stop();
      clearTimeout(timer);
      section.remove();
    },
  };
}
