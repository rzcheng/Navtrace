import "../styles/controls.css";
import type { App, Mounted } from "../core/app.ts";
import { DURATION_S } from "../core/app.ts";
import { DEFAULT_SPEC, DEVELOPMENT_SEED, M2_SEEDS, PRESETS, publishedStudy } from "../core/config.ts";
import type { ScenarioSpec } from "../core/contract.ts";
import type { Study } from "../core/scenario.ts";
import { matchingPreset, withPreset } from "../core/scenario.ts";
import type { DocName } from "../data/published.ts";
import { docUrl } from "../data/published.ts";
import type { NoiseControl } from "./controls-fields.ts";
import { noiseControl, numberField } from "./controls-fields.ts";
import type { FaultEdit } from "./controls-model.ts";
import {
  NO_SHIFT,
  OFFSET_LIMITS,
  SEED_HELP,
  TOO_LATE,
  addOffset,
  canStartFault,
  describeOffset,
  dropGps,
  faultKey,
  isSeed,
  nextFixUs,
  randomSeed,
} from "./controls-model.ts";
import { offsetPad } from "./controls-pad.ts";
import { el, svg } from "./dom.ts";
import { MAX_OFFSET_M, faultLabel, faultRange, listFaults, toSeconds } from "./timeline-model.ts";

type NoiseKey = "gpsNoiseStdM" | "wheelNoiseStdMps" | "gyroNoiseStdRadps" | "gyroBiasRadps";
type Faults = Pick<ScenarioSpec, "outages" | "offsets">;
type TabId = "faults" | "noise" | "seed";

const FAULT_SECONDS = 10;
/** How long an answer stays before the start time may take its place again. */
const ANSWER_MS = 4000;

/** Simulator settings only. Nothing here reaches the filter's own tuning. */
const NOISE: { key: NoiseKey; id: string; label: string; unit: string; min: number; max: number; step: number }[] = [
  { key: "gpsNoiseStdM", id: "gps", label: "GPS noise", unit: "m", min: 0.1, max: 3, step: 0.1 },
  { key: "wheelNoiseStdMps", id: "wheel", label: "Wheel noise", unit: "m/s", min: 0.01, max: 0.3, step: 0.01 },
  { key: "gyroNoiseStdRadps", id: "gyro", label: "Gyro noise", unit: "rad/s", min: 0.001, max: 0.05, step: 0.001 },
  { key: "gyroBiasRadps", id: "bias", label: "True gyro bias", unit: "rad/s", min: -0.1, max: 0.1, step: 0.005 },
];

/** Scenario, fault, noise and seed controls. */
export function mountControls(root: HTMLElement, app: App): Mounted {
  const stops: (() => void)[] = [];
  const spec = () => app.store.get().spec;

  // ------------------------------------------------------------- scenario

  const custom = el("option", { value: "", hidden: true }, "Your own faults");
  const scenario = el(
    "select",
    { id: "controls-scenario", "aria-describedby": "controls-scenario-summary" },
    custom,
    ...PRESETS.map((preset) => el("option", { value: preset.id }, preset.label)),
  );
  scenario.addEventListener("change", () => {
    if (scenario.value === "") return;
    // Only the faults change, so noise and seed settings survive the switch.
    app.setSpec(withPreset(spec(), app.presetById(scenario.value)));
  });
  const summary = el("p", { id: "controls-scenario-summary", class: "visually-hidden" });
  const reproduction = el(
    "p",
    { class: "controls-reproduction small", role: "status" },
  );
  const reproductionText = ({ name, report }: Study) => [
    el("strong", {}, "Reproduction"),
    ` of a recording from the ${name} study, not new evidence. `,
    el("a", { href: docUrl(report as DocName), target: "_blank", rel: "noopener" }, `${name} report`),
  ];

  // --------------------------------------------------------------- faults

  const startTime = el("strong", { class: "controls-start-time" });
  // Two lines are kept for it, so an answer moves nothing below.
  const startLine = el("p", { class: "controls-start", tabindex: -1 });

  const secondsHelp = `Use a duration from 0.2 to ${DURATION_S} s.`;
  const duration = (id: string, label: string) =>
    numberField({ id, label, min: 0.2, max: DURATION_S, value: FAULT_SECONDS, hideLabel: true, help: secondsHelp });
  const dropFor = duration("controls-drop-seconds", "Seconds without GPS");
  const offsetFor = duration("controls-offset-seconds", "Seconds of offset");

  const first = PRESETS.flatMap((preset) => preset.offsets)[0]!;
  // The line above the two boxes gives the unit.
  const axis = (id: string, label: string, value: number) =>
    numberField({ id, label, min: -MAX_OFFSET_M, max: MAX_OFFSET_M, value, help: OFFSET_LIMITS });
  const east = axis("controls-east", "East", first.dx);
  const north = axis("controls-north", "North", first.dy);
  const vectorText = el("p", { id: "controls-shift", class: "controls-shift" });
  const showVector = (dx: number, dy: number) => {
    vectorText.textContent = `Shift ${describeOffset(dx, dy)}`;
  };
  const pad = offsetPad((dx, dy) => {
    east.write(dx);
    north.write(dy);
    showVector(dx, dy);
    clearAnswer();
  });
  const readVector = () => {
    const dx = east.read();
    const dy = north.read();
    if (dx === null || dy === null) return null;
    pad.set(dx, dy);
    showVector(dx, dy);
    return { dx, dy };
  };
  for (const { input } of [east, north]) input.addEventListener("input", readVector);
  for (const field of [dropFor, offsetFor]) field.input.addEventListener("change", () => field.read());

  // Screen readers follow a region of their own, not the start time in playback.
  const announcer = el("p", { class: "visually-hidden", role: "status" });
  const undoButton = el("button", { class: "btn", type: "button", onclick: undo }, "Undo");
  const clearButton = el("button", { class: "btn", type: "button", onclick: clearFaults }, "Clear faults");
  /** The last change made here, kept only while the faults still match it. */
  let last: { before: Faults; afterKey: string } | null = null;
  /** What the last button did, shown where the start time stands. */
  let answer = "";
  let answeredAt = 0;

  function showStart(): void {
    const startUs = nextFixUs(app.store.get().timeS);
    if (answer) startLine.textContent = answer;
    else if (canStartFault(startUs)) {
      startTime.textContent = `${toSeconds(startUs).toFixed(1)} s`;
      if (!startTime.isConnected) startLine.replaceChildren("Start at ", startTime);
    } else startLine.textContent = TOO_LATE;
  }

  function say(message: string): void {
    answer = message;
    answeredAt = performance.now();
    // Blank first, so repeating the same message is still read out.
    announcer.textContent = "";
    announcer.textContent = message;
    showStart();
    showButtons();
  }

  function clearAnswer(): void {
    if (!answer) return;
    answer = "";
    showStart();
  }

  function showButtons(): void {
    const { activeElement } = document;
    undoButton.disabled = last === null;
    clearButton.disabled = listFaults(spec()).length === 0;
    // A button that has just switched itself off would drop the keyboard focus.
    const spent = [undoButton, clearButton].some((button) => button === activeElement && button.disabled);
    if (spent) startLine.focus({ preventScroll: true });
  }

  function setFaults(faults: Faults, message: string): void {
    const before = { outages: spec().outages, offsets: spec().offsets };
    app.setSpec(faults);
    last = { before, afterKey: faultKey(spec()) };
    say(message);
  }

  function apply({ faults, message }: FaultEdit): void {
    if (faults) setFaults(faults, message);
    else say(message);
  }

  function undo(): void {
    if (!last) return;
    const { before } = last;
    last = null;
    app.setSpec(before);
    say("Undone.");
  }

  function clearFaults(): void {
    setFaults({ outages: [], offsets: [] }, "GPS faults cleared.");
  }

  function add(durationS: number | "one fix"): void {
    const vector = readVector();
    if (!vector) return (east.read() === null ? east : north).input.focus();
    if (vector.dx === 0 && vector.dy === 0) return say(NO_SHIFT);
    apply(addOffset(spec(), nextFixUs(app.store.get().timeS), durationS, vector.dx, vector.dy));
  }

  const faultButton = (name: string, spoken: string, icon: SVGElement) =>
    el("button", { class: "btn controls-fault", type: "button", "aria-label": spoken }, icon, name);
  const dropButton = faultButton("Drop GPS", "Drop GPS", fixRow([0, 0, null, null, 0, 0]));
  dropButton.addEventListener("click", () => {
    const durationS = dropFor.read();
    if (durationS === null) return dropFor.input.focus();
    apply(dropGps(spec(), nextFixUs(app.store.get().timeS), durationS));
  });
  const spikeButton = faultButton("Spike", "Add a spike", fixRow([0, 0, 0, 1, 0, 0]));
  spikeButton.addEventListener("click", () => add("one fix"));
  const offsetButton = faultButton("Offset", "Add an offset", fixRow([0, 0, 1, 1, 1, 1]));
  offsetButton.addEventListener("click", () => {
    const durationS = offsetFor.read();
    if (durationS === null) return offsetFor.input.focus();
    add(durationS);
  });
  const action = (button: HTMLElement, ...rest: (Node | string)[]) =>
    el("div", { class: "controls-action" }, button, el("div", { class: "controls-action-rest" }, ...rest));
  const dropRow = action(dropButton, dropFor.label, dropFor.input, "s");
  const spikeRow = action(spikeButton, "1 fix", pad.mark());
  const offsetRow = action(offsetButton, offsetFor.label, offsetFor.input, "s", pad.mark());

  // ---------------------------------------------------------- noise, seed

  const noise = {} as Record<NoiseKey, NoiseControl>;
  for (const { key, id, ...rest } of NOISE) {
    noise[key] = noiseControl({
      ...rest,
      id: `controls-${id}`,
      standard: DEFAULT_SPEC[key],
      onChange: (value) => app.setSpec({ [key]: value }),
    });
  }

  const seedField = numberField({
    id: "controls-seed",
    label: "Seed",
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
    value: spec().seed,
    help: SEED_HELP,
    check: isSeed,
  });
  seedField.input.step = "1";
  seedField.input.inputMode = "numeric";
  const setSeed = (seed: number) => {
    seedField.write(seed);
    app.setSpec({ seed });
  };
  seedField.input.addEventListener("change", () => {
    const seed = seedField.read();
    if (seed !== null) setSeed(seed);
  });
  const newSeed = el("button", { class: "btn", type: "button", onclick: () => setSeed(randomSeed(spec().seed)) }, "New seed");
  const pick = (seed: number) =>
    el("button", { class: "btn", type: "button", value: seed, onclick: () => setSeed(seed) }, String(seed));
  const picks = [pick(DEVELOPMENT_SEED), ...M2_SEEDS.map(pick)];

  const resetButton = el("button", { class: "btn", type: "button", "aria-label": "Reset all to defaults" }, "Reset all");
  resetButton.addEventListener("click", () => {
    app.setSpec(DEFAULT_SPEC);
    // Also restore boxes whose refused text never reached the spec.
    for (const { key } of NOISE) noise[key].write(DEFAULT_SPEC[key]);
    seedField.write(DEFAULT_SPEC.seed);
    for (const field of [dropFor, offsetFor]) field.write(FAULT_SECONDS);
    east.write(first.dx);
    north.write(first.dy);
    readVector();
    resetSaid.textContent = "";
    resetSaid.textContent = "Faults, noise and seed are back to the project's defaults.";
  });
  const resetSaid = el("p", { class: "visually-hidden", role: "status" });
  const footRow = el("div", { class: "controls-foot-row" }, clearButton, undoButton, resetButton);

  // ----------------------------------------------------------------- tabs

  // Three names that stay in sight, so noise and seed are found at first look.
  const faultNote = el("span", { class: "controls-note" });
  const noiseNote = el("span", { class: "controls-note" });
  const seedNote = el("span", { class: "controls-note" });
  const tab = (id: TabId, name: string, note: HTMLElement, ...children: Node[]) => ({
    button: el(
      "button",
      {
        class: "controls-tab",
        type: "button",
        role: "tab",
        id: `controls-tab-${id}`,
        "aria-controls": `controls-panel-${id}`,
        onclick: () => select(id),
      },
      el("span", { class: "controls-tab-name" }, name),
      " ",
      note,
    ),
    body: el(
      "div",
      { class: "controls-body", role: "tabpanel", id: `controls-panel-${id}`, "aria-labelledby": `controls-tab-${id}` },
      ...children,
    ),
    id,
  });

  const tabs = [
    tab(
      "faults",
      "GPS faults",
      faultNote,
      startLine,
      dropRow,
      dropFor.error,
      spikeRow,
      offsetRow,
      offsetFor.error,
      el(
        "div",
        { class: "controls-vector", role: "group", "aria-labelledby": "controls-shift" },
        pad.node,
        vectorText,
        el("div", { class: "field", style: { "grid-area": "east" } }, east.label, east.input),
        el("div", { class: "field", style: { "grid-area": "north" } }, north.label, north.input),
      ),
      east.error,
      north.error,
    ),
    tab(
      "noise",
      "Noise",
      noiseNote,
      el("p", { class: "muted small" }, "Simulated sensors only. The filter's tuning is fixed."),
      ...NOISE.map(({ key }) => noise[key].node),
    ),
    tab(
      "seed",
      "Seed",
      seedNote,
      el("div", { class: "controls-seed" }, el("div", { class: "field" }, seedField.label, seedField.input), newSeed),
      seedField.error,
      el(
        "div",
        { class: "controls-picks", role: "group", "aria-labelledby": "controls-development" },
        el("p", { id: "controls-development", class: "small" }, "Development seed"),
        picks[0]!,
      ),
      el(
        "div",
        { class: "controls-picks", role: "group", "aria-labelledby": "controls-consumed" },
        el("p", { id: "controls-consumed", class: "small" }, "M2 study seeds"),
        ...picks.slice(1),
      ),
    ),
  ];
  const tablist = el(
    "div",
    { class: "controls-tablist", role: "tablist", "aria-label": "What to change" },
    ...tabs.map(({ button }) => button),
  );
  const tabRow = el("div", { class: "controls-tabs" }, tablist);

  function select(id: TabId, focus = false): void {
    for (const { id: each, button, body } of tabs) {
      const chosen = each === id;
      button.setAttribute("aria-selected", String(chosen));
      button.tabIndex = chosen ? 0 : -1;
      body.hidden = !chosen;
      if (!chosen) continue;
      clearButton.hidden = undoButton.hidden = each !== "faults";
      if (focus) button.focus({ preventScroll: true });
      // Start at the top of the new settings if the last ones were scrolled.
      const hiddenPx = tabRow.getBoundingClientRect().bottom - body.getBoundingClientRect().top;
      if (hiddenPx > 0) scrollerOf(panel).scrollBy({ top: -hiddenPx, behavior: "instant" });
    }
  }
  tablist.addEventListener("keydown", (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const at = tabs.findIndex(({ body }) => !body.hidden);
    const next: Record<string, number> = {
      ArrowRight: (at + 1) % tabs.length,
      ArrowLeft: (at + tabs.length - 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    };
    const target = next[event.key];
    if (target === undefined) return;
    event.preventDefault();
    select(tabs[target]!.id, true);
  });

  // --------------------------------------------------------------- layout

  const end = el("div", { class: "controls-end" });
  const panel = el(
    "section",
    { class: "controls", "aria-label": "Simulation controls" },
    el(
      "div",
      { class: "controls-scenario" },
      el("div", { class: "field" }, el("label", { for: "controls-scenario" }, "Scenario"), scenario),
      summary,
      reproduction,
    ),
    tabRow,
    ...tabs.map(({ body }) => body),
    el("div", { class: "controls-foot" }, footRow, resetSaid),
    announcer,
    end,
    el("div", { class: "controls-more" }),
  );
  root.append(panel);
  select("faults");

  // A shadow along the bottom edge says that there is more below.
  const more = new IntersectionObserver(([entry]) => panel.toggleAttribute("data-more", !entry!.isIntersecting));
  more.observe(end);
  stops.push(() => more.disconnect());

  // -------------------------------------------------------------- updates

  stops.push(
    app.store.watch(
      (s) => nextFixUs(s.timeS),
      () => {
        if (performance.now() - answeredAt >= ANSWER_MS) answer = "";
        showStart();
      },
    ),
    app.store.watch(
      (s) => s.spec,
      (current) => {
        const preset = matchingPreset(current, PRESETS);
        custom.hidden = preset !== null;
        scenario.value = preset?.id ?? "";
        const faults = listFaults(current);
        summary.textContent =
          faults.length === 0
            ? "Every GPS fix arrives, with ordinary noise."
            : faults.length > 3
              ? `${faults.length} GPS faults, shown on the timeline.`
              : faults.map((fault) => `${faultLabel(fault)}, ${faultRange(fault)}.`).join(" ");

        faultNote.textContent = faults.length === 0 ? "None" : faults.length === 1 ? "1 fault" : `${faults.length} faults`;
        const noiseChanged = NOISE.some(({ key }) => current[key] !== DEFAULT_SPEC[key]);
        noiseNote.textContent = noiseChanged ? "Changed" : "Default";
        // Faults edited elsewhere, such as on the timeline, can be undone there.
        if (last && faultKey(current) !== last.afterKey) last = null;
        clearAnswer();
        showButtons();
        resetSaid.textContent = "";
      },
    ),
    app.store.watch(
      (s) => publishedStudy(s.spec),
      (study) => reproduction.replaceChildren(...(study ? reproductionText(study) : [])),
    ),
    app.store.watch(
      (s) => s.spec.seed,
      (seed) => {
        seedNote.textContent = String(seed);
        seedField.write(seed);
        for (const button of picks) button.setAttribute("aria-pressed", String(button.value === String(seed)));
      },
    ),
    ...NOISE.map(({ key }) => app.store.watch((s) => s.spec[key], (value) => noise[key].write(value))),
  );
  pad.set(first.dx, first.dy);
  showVector(first.dx, first.dy);

  return {
    destroy() {
      for (const stop of stops) stop();
      pad.destroy();
      panel.remove();
    },
  };
}

/** GPS fixes in a row over time: 0 in place, 1 moved, null never sent. */
function fixRow(fixes: readonly (0 | 1 | null)[]): SVGElement {
  const flat = !fixes.includes(1);
  const d = fixes.map((fix, i) => (fix === null ? "" : `M${2 + 5 * i} ${flat ? 5.5 : fix ? 1 : 10}v7`)).join("");
  return svg("svg", { viewBox: "0 0 29 18", width: 29, height: 18, "aria-hidden": "true" }, svg("path", { d }));
}

/** What scrolls the panel: a box around it, or the page itself on a phone. */
function scrollerOf(node: HTMLElement): Element {
  for (let box = node.parentElement; box && box !== document.body; box = box.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(box).overflowY)) return box;
  }
  return document.scrollingElement ?? document.documentElement;
}
