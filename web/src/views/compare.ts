import "../styles/controls.css";
import "../styles/compare.css";
import { mountChart } from "../charts/charts.ts";
import { outsideClaim } from "../charts/model.ts";
import type { App, Mounted } from "../core/app.ts";
import { DEFAULT_SPEC, M2_SEEDS, PRESETS, SETTLING, publishedStudy } from "../core/config.ts";
import type { CameraMode, MethodId, MethodResult, Preset, RunResult, ScenarioSpec } from "../core/contract.ts";
import { GPS_STATUS, GRID_SIZE, METHODS } from "../core/contract.ts";
import { matchingPreset, withPreset } from "../core/scenario.ts";
import type { DocName } from "../data/published.ts";
import { M2_RMSE, docUrl, shown } from "../data/published.ts";
import { nearestDecisionIndex, positionSettling } from "../metrics/metrics.ts";
import { createStage, layoutPanes } from "../scene/stage.ts";
import { numberField } from "../ui/controls-fields.ts";
import { isSeed, randomSeed } from "../ui/controls-model.ts";
import { el } from "../ui/dom.ts";
import { degrees, fixed, meters } from "../ui/format.ts";
import { IDENTITY } from "../ui/identity.ts";
import { pathKey } from "../ui/readouts.ts";
import { mountTimeline } from "../ui/timeline.ts";
import { EXAMPLE, openExample } from "./opening.ts";

/** Below this there is room for two panes, one above the other. */
const PHONE = "(max-width: 719px)";
/** At most about 15 updates a second, which is as fast as digits can be read. */
const UPDATE_MS = 66;
const NOISE_KEYS = ["gpsNoiseStdM", "wheelNoiseStdMps", "gyroNoiseStdRadps", "gyroBiasRadps"] as const;
/** Two EKFs that never come further apart than this look the same on the track. */
const ALIKE_M = 1;
/** Cases in which the gate has opposite effects in the M2 study. Each points to the other. */
const COUNTERPART: Record<string, { id: string; timeS: number }> = {
  dropout_offset: { id: "offset", timeS: 38 },
  offset: { id: EXAMPLE.preset, timeS: EXAMPLE.timeS },
};
/** Short names, because each pane carries its full name right below. */
const PAIRS: readonly { ids: readonly [MethodId, MethodId]; name: string }[] = [
  { ids: ["ekf", "gated"], name: "Basic and gated" },
  { ids: ["dr", "ekf"], name: "DR and basic" },
  { ids: ["dr", "gated"], name: "DR and gated" },
];
const CAMERAS: readonly { mode: CameraMode; name: string; hint: string }[] = [
  { mode: "orbit", name: "Orbit", hint: "Look around freely" },
  { mode: "chase", name: "Chase", hint: "Drive behind the real robot" },
  { mode: "top", name: "Top", hint: "Look straight down" },
];

const hasStandardNoise = (spec: ScenarioSpec) => NOISE_KEYS.every((key) => spec[key] === DEFAULT_SPEC[key]);
const named = (id: MethodId) => [pathKey(id, IDENTITY[id].onPaper), IDENTITY[id].name] as const;
const live = () => el("span", { class: "tag-live" }, "Live demo");
const study = () => el("span", { class: "tag-study" }, "Published study");
const plainSeconds = (us: number) => `${us / 1e6} s`;

/** Keeps a length and its unit on one line in narrow table cells. */
const keepUnit = (text: string) => text.replace(/ m$/, "\u00a0m");

/** What the gate did in one run, in words. Counts come from that run only. */
export function describeRun(result: RunResult): string {
  const { cleanAccepted, cleanRejected, faultAccepted, faultRejected } = result.methods.gated.metrics;
  const clean = cleanAccepted + cleanRejected;
  const faulty = faultAccepted + faultRejected;
  const fixes = (n: number, kind: string) => `${n} ${kind} ${n === 1 ? "fix" : "fixes"}`;
  if (clean + faulty === 0) return "In this run no GPS fix reached the filters.";
  if (faulty === 0) return `In this run the gate rejected ${cleanRejected} of ${fixes(clean, "clean")}. There were no faulty ones.`;
  if (clean === 0) return `In this run the gate rejected ${faultRejected} of ${fixes(faulty, "faulty")}. There were no clean ones.`;
  return `In this run the gate rejected ${faultRejected} of ${fixes(faulty, "faulty")} and ${cleanRejected} of ${clean} clean ${clean === 1 ? "one" : "ones"}.`;
}

/** Largest distance between the two EKFs at any moment of a run, in meters. */
function widestGap({ methods: { ekf, gated } }: RunResult): number {
  let widest = 0;
  for (let i = 0; i < GRID_SIZE; i++) {
    widest = Math.max(widest, Math.hypot(ekf.run.px[i]! - gated.run.px[i]!, ekf.run.py[i]! - gated.run.py[i]!));
  }
  return widest;
}

/** Running totals of accepted and rejected fixes, one entry per decision. */
function runningCounts({ run }: MethodResult): { accepted: Uint32Array; rejected: Uint32Array } {
  const accepted = new Uint32Array(run.gps.count);
  const rejected = new Uint32Array(run.gps.count);
  let [a, r] = [0, 0];
  for (let i = 0; i < run.gps.count; i++) {
    if (run.gps.status[i] === GPS_STATUS.ACCEPTED) a++;
    else if (run.gps.status[i] === GPS_STATUS.REJECTED) r++;
    accepted[i] = a;
    rejected[i] = r;
  }
  return { accepted, rejected };
}

/** Writes text only when it changed, so playback does not disturb the page. */
function write(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

/** Side-by-side view of the same recording through each method. */
export function mountCompare(root: HTMLElement, app: App): Mounted {
  const { store } = app;
  const stops: (() => void)[] = [];
  const parts: Mounted[] = [];
  const phone = window.matchMedia(PHONE);

  // Nothing has been chosen yet, so open where the estimates visibly differ.
  if (store.get().spec === DEFAULT_SPEC) openExample(app);

  // Every pane needs its own path, whatever was hidden in the lab. The shared
  // camera follows the real robot, the one thing that all panes have.
  const before = store.get();
  const visible = { truth: true, dr: true, ekf: true, gated: true };
  store.set({ visible, followed: "truth", showEllipses: true, showGps: true, focus: null });

  // ------------------------------------------------------ scenario and seed

  const choose = (preset: Preset) => app.setSpec(withPreset(store.get().spec, preset));
  const showCase = (id: string, timeS: number) => {
    app.pause();
    choose(app.presetById(id));
    app.seek(timeS);
  };
  const scenarioButtons = PRESETS.map((preset) =>
    el("button", { class: "btn", type: "button", onclick: () => choose(preset) }, preset.label),
  );
  const custom = el("option", { value: "", hidden: true }, "Your own faults");
  const scenarioSelect = el(
    "select",
    {
      id: "compare-scenario",
      onchange: () => scenarioSelect.value && choose(app.presetById(scenarioSelect.value)),
    },
    custom,
    ...PRESETS.map((preset) => el("option", { value: preset.id }, preset.label)),
  );

  const seedField = numberField({
    id: "compare-seed",
    label: "Seed",
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
    value: before.spec.seed,
    help: "Use a whole number, 0 or higher.",
    check: isSeed,
  });
  seedField.input.step = "1";
  seedField.input.inputMode = "numeric";
  seedField.input.addEventListener("change", () => {
    const seed = seedField.read();
    if (seed !== null) app.setSpec({ seed });
  });
  const newSeed = el(
    "button",
    { class: "btn", type: "button", onclick: () => app.setSpec({ seed: randomSeed(store.get().spec.seed) }) },
    "New seed",
  );

  const sentence = el("p", { class: "compare-sentence", role: "status" });
  const note = el("p", { class: "compare-note small", hidden: true });

  // --------------------------------------------------- panes and camera

  const pairSelect = el(
    "select",
    { id: "compare-pair", onchange: () => buildStage() },
    ...PAIRS.map(({ name }, i) => el("option", { value: i }, name)),
  );
  const pairField = el(
    "div",
    { class: "compare-pair field" },
    el("label", { for: "compare-pair" }, "Panes"),
    pairSelect,
  );
  const cameras = CAMERAS.map(({ mode, name, hint }) => {
    const button = el(
      "button",
      { class: "btn", type: "button", title: hint, onclick: () => store.set({ camera: mode, focus: null }) },
      name,
    );
    stops.push(store.watch((s) => s.camera === mode, (on) => button.setAttribute("aria-pressed", String(on))));
    return button;
  });
  const cameraField = el(
    "div",
    { class: "compare-camera", role: "group", "aria-labelledby": "compare-camera-title" },
    el("span", { class: "compare-camera-title", id: "compare-camera-title" }, "Camera"),
    el("div", { class: "compare-segments" }, ...cameras),
  );

  const top = el(
    "header",
    { class: "compare-top" },
    el(
      "div",
      { class: "compare-title" },
      el("h1", {}, "One recording, three estimates"),
      el("p", { class: "muted" }, "Each pane replays the same sensor data. The white line is the true path."),
    ),
    el(
      "div",
      { class: "compare-seed" },
      seedField.label,
      seedField.input,
      newSeed,
      seedField.error,
    ),
    el("div", { class: "compare-scenarios compare-segments", role: "group", "aria-label": "Scenario" }, ...scenarioButtons),
    el("div", { class: "compare-scenario-select field" }, el("label", { for: "compare-scenario" }, "Scenario"), scenarioSelect),
    el("div", { class: "compare-said" }, live(), sentence, note),
    pairField,
    cameraField,
  );

  // ---------------------------------------------------------- pane headers

  const heads = METHODS.map((id) => {
    const verdict = el("span", { class: "compare-verdict" });
    const error = el("dd", { class: "compare-error" });
    const ellipse = el("dd");
    const gps = el("dd");
    const item = (name: string, value: HTMLElement) => el("div", {}, el("dt", {}, name), value);
    const node = el(
      "section",
      { class: "compare-head", "aria-label": IDENTITY[id].name },
      el("div", { class: "compare-head-top" }, el("h2", {}, ...named(id)), verdict),
      el(
        "dl",
        {},
        item("Error now", error),
        item("Its 95% ellipse", ellipse),
        item("GPS used / rejected", gps),
      ),
    );
    return { id, node, verdict, error, ellipse, gps };
  });

  const stageRoot = el("div", { class: "compare-stage" }, ...heads.map((head) => head.node));
  let stage: Mounted | null = null;
  let panes: readonly MethodId[] = METHODS;

  function buildStage(): void {
    stage?.destroy();
    panes = phone.matches ? PAIRS[Number(pairSelect.value)]!.ids : METHODS;
    for (const head of heads) head.node.hidden = !panes.includes(head.id);
    placeHeads();
    // The headers name the panes, so the stage's own labels stay empty.
    stage = createStage(stageRoot, app, { panes: panes.map((id) => ({ id, label: "", methods: [id] })) });
  }

  /** Puts each header across the top of its own pane. */
  function placeHeads(): void {
    const { clientWidth, clientHeight } = stageRoot;
    if (clientWidth === 0) return;
    const rects = layoutPanes(panes.length, clientWidth, clientHeight);
    panes.forEach((id, i) => {
      const { style } = heads.find((head) => head.id === id)!.node;
      const { x, y, width } = rects[i]!;
      style.left = `${x}px`;
      style.top = `${y}px`;
      style.width = `${width}px`;
    });
  }

  // --------------------------------------------------------------- results

  const liveCaption = el("span", { class: "muted" });
  const liveBody = el("tbody");
  const liveTable = el(
    "table",
    { class: "compare-table" },
    el("caption", { class: "visually-hidden" }, "Whole-run results of this demo run, one column per method"),
    el(
      "thead",
      {},
      el(
        "tr",
        {},
        el("th", { scope: "col" }, "Whole run"),
        ...METHODS.map((id) =>
          el(
            "th",
            { scope: "col" },
            el(
              "span",
              { class: "compare-method" },
              pathKey(id, IDENTITY[id].onPaper),
              " ",
              el("span", { class: "compare-long" }, IDENTITY[id].name),
              el("span", { class: "compare-short", "aria-hidden": "true" }, IDENTITY[id].short),
            ),
          ),
        ),
      ),
    ),
    liveBody,
  );
  const settlingNote = el("p", { class: "muted small" });
  const publishedBox = el("div", { class: "compare-published" });
  const rerunText = el("p", { id: "compare-reruns-title" });
  const seedButtons = M2_SEEDS.map((seed) =>
    el("button", { class: "btn num", type: "button", onclick: () => rerunStudySeed(seed) }, String(seed)),
  );

  /** Same seed and the study's own noise, so the recording is the study's. */
  function rerunStudySeed(seed: number): void {
    const { outages, offsets } = store.get().spec;
    app.setSpec({ ...DEFAULT_SPEC, outages, offsets, seed });
  }

  const results = el(
    "div",
    { class: "compare-results" },
    el(
      "section",
      { "aria-labelledby": "compare-live-title" },
      el("div", { class: "compare-heading" }, el("h2", { id: "compare-live-title" }, "This run"), live(), liveCaption),
      el("div", { class: "scroll-x", tabindex: 0, role: "region", "aria-labelledby": "compare-live-title" }, liveTable),
      settlingNote,
    ),
    el(
      "section",
      { "aria-labelledby": "compare-study-title" },
      el("div", { class: "compare-heading" }, el("h2", { id: "compare-study-title" }, "Beside the published study")),
      publishedBox,
      el(
        "div",
        { class: "compare-reruns", role: "group", "aria-labelledby": "compare-reruns-title" },
        rerunText,
        ...seedButtons,
      ),
    ),
  );

  function renderLiveTable(result: RunResult, preset: Preset | null): void {
    const row = (name: string, value: (method: MethodResult, id: MethodId) => string) =>
      el(
        "tr",
        {},
        el("th", { scope: "row" }, name),
        ...METHODS.map((id) => el("td", {}, keepUnit(value(result.methods[id], id)))),
      );
    const share = (part: number, total: number, id: MethodId) =>
      id === "dr" ? "no GPS" : total === 0 ? "none sent" : `${part} of ${total}`;
    const settled = (errors: Float64Array, window: Preset["recoveryWindows"][number]) => {
      const s = positionSettling(errors, window, SETTLING.limitM, SETTLING.dwellUs);
      if (s.status === "within_limit_at_return") return "already settled";
      if (s.status === "recovered") return `${fixed(s.startDelayS, 2)} s later`;
      return s.status === "not_observed" ? "did not settle" : "too short to tell";
    };
    const windows = preset?.recoveryWindows ?? [];
    liveBody.replaceChildren(
      row("Position RMSE", (m) => meters(m.metrics.positionRmseM, 3)),
      row("Largest error", (m) => meters(m.metrics.maxPositionErrorM, 3)),
      row("Final error", (m) => meters(m.metrics.finalPositionErrorM, 3)),
      row("Heading RMSE", (m) => degrees(m.metrics.headingRmseRad, 2)),
      row("Clean fixes rejected", ({ metrics: m }, id) => share(m.cleanRejected, m.cleanAccepted + m.cleanRejected, id)),
      row("Faulty fixes accepted", ({ metrics: m }, id) => share(m.faultAccepted, m.faultAccepted + m.faultRejected, id)),
      ...windows.map((w) =>
        row(
          `Settles after ${plainSeconds(w.referenceUs)} (watched to ${plainSeconds(w.observationEndUs)})`,
          (m) => settled(m.series.positionErrorM, w),
        ),
      ),
    );
    const dwell = plainSeconds(SETTLING.dwellUs);
    settlingNote.textContent =
      "RMSE is the root mean square error over the whole recording. Clean and faulty are the simulator's labels; the filters never see them." +
      (windows.length > 0
        ? ` A method has settled once its error stays at or below ${SETTLING.limitM} m for ${dwell}. The time given is when that stretch begins, counted from when the fault ends.`
        : preset
          ? ""
          : " Settling is only defined for the five study scenarios.");
  }

  function renderPublished(result: RunResult, preset: Preset | null): void {
    const { spec } = result.recording;
    const published = M2_RMSE.find((r) => r.id === preset?.id);
    if (!published) {
      publishedBox.replaceChildren(
        el("p", {}, "These faults are your own, so there is no published result to show."),
      );
      return;
    }
    const doc = published.dr.median.doc;
    const values = METHODS.map((id) => ({
      id,
      now: result.methods[id].metrics.positionRmseM,
      range: published[id],
    }));
    const table = el(
      "table",
      { class: "compare-table" },
      el("caption", { class: "visually-hidden" }, `Position RMSE for ${preset!.label}: this demo run and the published study`),
      el(
        "thead",
        {},
        el(
          "tr",
          {},
          el("th", { scope: "col" }, "Position RMSE"),
          el("th", { scope: "col" }, live(), el("span", { class: "compare-sub" }, `Seed ${spec.seed}`)),
          el("th", { scope: "col" }, study(), el("span", { class: "compare-sub" }, "Median [lowest, highest]")),
        ),
      ),
      el(
        "tbody",
        {},
        ...values.map(({ id, now, range }) =>
          el(
            "tr",
            {},
            el("th", { scope: "row" }, el("span", { class: "compare-method" }, ...named(id))),
            el("td", {}, keepUnit(meters(now, 3))),
            el("td", {}, `${shown(range.median)}\u00a0m `, el("span", { class: "compare-bracket" }, `[${shown(range.low)}, ${shown(range.high)}]`)),
          ),
        ),
      ),
    );
    publishedBox.replaceChildren(
      el("div", { class: "scroll-x" }, table),
      rangePlot(values.map(({ id, now, range }) => ({ id, now, low: range.low.value, mid: range.median.value, high: range.high.value }))),
      el(
        "p",
        { class: "small" },
        `The study ran seeds ${M2_SEEDS.slice(0, -1).join(", ")} and ${M2_SEEDS.at(-1)}. One demo run is a single draw of the noise, so it can land outside that range. Source: `,
        el("a", { href: docUrl(doc), target: "_blank", rel: "noopener" }, `docs/${doc}`),
        ".",
      ),
    );
  }

  // ---------------------------------------------------------------- layout

  const chart = (name: "error" | "nis") => el("div", { class: "compare-chart", "data-for": name });
  const errorChart = chart("error");
  const nisChart = chart("nis");
  const timeline = el("div", { class: "compare-timeline" });
  const page = el(
    "div",
    { class: "compare" },
    el(
      "div",
      { class: "compare-page" },
      top,
      stageRoot,
      timeline,
      el(
        "section",
        { class: "compare-charts", "aria-labelledby": "compare-charts-title" },
        el("div", { class: "compare-heading" }, el("h2", { id: "compare-charts-title" }, "Over time"), live()),
        errorChart,
        nisChart,
      ),
      el(
        "p",
        { class: "compare-caption muted small" },
        "EKF stands for extended Kalman filter. Its 95% ellipse is the area where the filter itself expects the true position to be 95% of the time. The two sizes are half the ellipse's length and half its width. The gated EKF is the same filter with one extra step: it rejects a GPS fix that lands too far from its prediction.",
      ),
      results,
    ),
  );
  root.append(page);

  buildStage();
  const sizes = new ResizeObserver(() => {
    placeHeads();
    // Keyboard focus stops clear of the docked timeline, which grows with its lanes.
    page.style.setProperty("--compare-dock", `${timeline.offsetHeight}px`);
  });
  sizes.observe(stageRoot);
  sizes.observe(timeline);
  phone.addEventListener("change", buildStage);
  parts.push(mountTimeline(timeline, app));
  parts.push(mountChart(errorChart, app, { chart: "error", methods: METHODS, height: 190 }));
  parts.push(mountChart(nisChart, app, { chart: "nis", methods: ["ekf", "gated"], height: 190 }));

  // --------------------------------------------------------------- updates

  let counts: Record<string, ReturnType<typeof runningCounts>> = {};
  let outside: Record<string, Uint8Array | null> = {};

  function renderNow(): void {
    timer = 0;
    renderedAt = performance.now();
    const { result, timeS } = store.get();
    if (!result) return;
    const index = Math.min(GRID_SIZE - 1, Math.floor(timeS * 100 + 1e-6));
    for (const { id, verdict, error, ellipse, gps } of heads) {
      const { run, series } = result.methods[id];
      write(error, meters(series.positionErrorM[index]));
      const claim = outside[id];
      if (!claim || !series.majorAxisM || !series.minorAxisM) {
        write(ellipse, "none");
        write(gps, "ignores GPS");
        write(verdict, "Reports no uncertainty");
        continue;
      }
      const major = series.majorAxisM[index]!;
      write(ellipse, `${fixed(major, major < 100 ? 2 : 0)} \u00d7 ${meters(series.minorAxisM[index])}`);
      const isOutside = claim[index] === 1;
      write(verdict, isOutside ? "Truth is outside its ellipse" : "Truth is inside its ellipse");
      verdict.toggleAttribute("data-outside", isOutside);
      const last = nearestDecisionIndex(run.gps, timeS);
      write(gps, last < 0 ? "0 / 0" : `${counts[id]!.accepted[last]} / ${counts[id]!.rejected[last]}`);
    }
  }
  let timer = 0;
  let renderedAt = 0;

  stops.push(
    store.watch(
      (s) => s.spec,
      (spec) => {
        const preset = matchingPreset(spec, PRESETS);
        scenarioButtons.forEach((button, i) => button.setAttribute("aria-pressed", String(PRESETS[i] === preset)));
        custom.hidden = preset !== null;
        scenarioSelect.value = preset?.id ?? "";
        // The study only ran its own five scenarios.
        rerunText.textContent = preset
          ? "Rerun a study seed. It reproduces a published recording and adds no new evidence."
          : "The M2 study never ran these faults. Pick one of the five scenarios above to rerun a study seed.";
        const published = publishedStudy(spec)?.name === "M2";
        seedButtons.forEach((button, i) => {
          button.disabled = preset === null;
          button.setAttribute("aria-pressed", String(published && M2_SEEDS[i] === spec.seed));
        });
      },
    ),
    store.watch((s) => s.spec.seed, (seed) => seedField.write(seed)),
    store.watch(
      (s) => s.result,
      (result) => {
        if (!result) return;
        const { spec } = result.recording;
        const preset = matchingPreset(spec, PRESETS);
        counts = Object.fromEntries(METHODS.map((id) => [id, runningCounts(result.methods[id])]));
        outside = Object.fromEntries(METHODS.map((id) => [id, outsideClaim(result.recording.truth, result.methods[id].run)]));
        sentence.textContent = describeRun(result);
        liveCaption.textContent = `${preset?.label ?? "Your own faults"}, seed ${spec.seed}`;
        renderNote(result, preset);
        renderLiveTable(result, preset);
        renderPublished(result, preset);
      },
    ),
    store.subscribe(() => {
      if (timer) return;
      const wait = renderedAt + UPDATE_MS - performance.now();
      if (wait <= 0) renderNow();
      else timer = window.setTimeout(renderNow, wait);
    }),
  );
  renderNow();

  /**
   * Says when a run differs from the study or repeats a published recording,
   * and where to look next if this case alone would mislead.
   */
  function renderNote(result: RunResult, preset: Preset | null): void {
    const { spec } = result.recording;
    const study = publishedStudy(spec);
    const parts: (Node | string)[] = [];
    const link = (text: string, onclick: () => void) => el("button", { class: "compare-link", type: "button", onclick }, text);
    if (!hasStandardNoise(spec)) {
      parts.push(
        "The sensor noise or gyro bias was changed in the lab, so this run does not use the study's settings. ",
        link("Use the study's settings", () => app.setSpec(Object.fromEntries(NOISE_KEYS.map((key) => [key, DEFAULT_SPEC[key]])))),
        ". ",
      );
    } else if (study) {
      parts.push(
        `Same recording as in the published ${study.name} study (`,
        el("a", { href: docUrl(study.report as DocName), target: "_blank", rel: "noopener" }, `docs/${study.report}`),
        "). It is a reproduction, not new evidence. ",
      );
    }
    const gapM = widestGap(result);
    const other = preset && COUNTERPART[preset.id];
    if (gapM < ALIKE_M) {
      parts.push(
        `The two EKFs are never more than ${meters(Math.ceil(gapM * 100) / 100)} apart in this run. `,
        link("Show a case where they differ", () => showCase(EXAMPLE.preset, EXAMPLE.timeS)),
      );
    } else if (other) {
      parts.push(
        "One case does not settle whether a gate helps. Compare it with ",
        link(app.presetById(other.id).label, () => showCase(other.id, other.timeS)),
        ".",
      );
    }
    note.hidden = parts.length === 0;
    note.replaceChildren(...parts);
  }

  return {
    destroy() {
      for (const stop of stops) stop();
      clearTimeout(timer);
      sizes.disconnect();
      phone.removeEventListener("change", buildStage);
      for (const part of parts) part.destroy();
      stage?.destroy();
      page.remove();
      const { followed, showEllipses, showGps } = before;
      store.set({ visible: before.visible, followed, showEllipses, showGps });
    },
  };
}

interface RangeRow {
  id: MethodId;
  now: number;
  low: number;
  mid: number;
  high: number;
}

/**
 * The published range as a dark bar and this run as a yellow diamond, on a log
 * scale in meters. The table above holds the same numbers as text.
 */
function rangePlot(rows: readonly RangeRow[]): HTMLElement {
  const all = rows.flatMap((r) => [r.now, r.low, r.high]).filter((v) => v > 0);
  const from = Math.min(-1, Math.floor(Math.log10(Math.min(...all))));
  const to = Math.max(Math.log10(30), Math.log10(Math.max(...all) * 1.2));
  const at = (value: number) => `${(100 * (Math.log10(Math.max(value, 10 ** from)) - from)) / (to - from)}%`;
  const ticks = Array.from({ length: Math.floor(to) - from + 1 }, (_, i) => 10 ** (from + i));
  const mark = (kind: string, left: string, width?: string) =>
    el("span", { class: `compare-${kind}`, style: width ? { left, width } : { left } });
  const grid = () => ticks.map((tick) => mark("tick", at(tick)));
  return el(
    "div",
    { class: "compare-range", "aria-hidden": "true" },
    ...rows.map((r) =>
      el(
        "div",
        { class: "compare-range-row" },
        el("span", {}, IDENTITY[r.id].name),
        el(
          "div",
          { class: "compare-track" },
          ...grid(),
          mark("span", at(r.low), `calc(${at(r.high)} - ${at(r.low)})`),
          mark("median", at(r.mid)),
          mark("now", at(r.now)),
        ),
      ),
    ),
    el(
      "div",
      { class: "compare-range-row compare-range-axis" },
      el("span", {}, "Log scale"),
      el(
        "div",
        { class: "compare-track" },
        ...ticks.map((tick) =>
          el("span", { class: "compare-tick-label", style: { left: at(tick) } }, `${Number(tick.toPrecision(1))} m`),
        ),
      ),
    ),
    el(
      "div",
      { class: "compare-range-key" },
      el("span", {}, mark("now", "0"), "This demo run"),
      el("span", {}, mark("span", "0"), "Published range, with the median marked"),
    ),
  );
}
