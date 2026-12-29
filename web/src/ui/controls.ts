import "../styles/controls.css";
import type { App, Mounted } from "../core/app.ts";
import { DURATION_S } from "../core/app.ts";
import { DEFAULT_SPEC, DEVELOPMENT_SEED, M2_SEEDS, PRESETS } from "../core/config.ts";
import type { ScenarioSpec } from "../core/contract.ts";
import { isM2Recording, matchingPreset, withPreset } from "../core/scenario.ts";
import type { NoiseControl } from "./controls-fields.ts";
import { noiseControl, numberField } from "./controls-fields.ts";
import type { FaultEdit } from "./controls-model.ts";
import {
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
import { faultLabel, faultRange, listFaults, toSeconds } from "./timeline-model.ts";

type NoiseKey = "gpsNoiseStdM" | "wheelNoiseStdMps" | "gyroNoiseStdRadps" | "gyroBiasRadps";
type Faults = Pick<ScenarioSpec, "outages" | "offsets">;

const M2_REPORT = "https://github.com/rzcheng/Navtrace/blob/main/docs/m2_results.md";
const FAULT_SECONDS = 10;
const MAX_OFFSET_M = 100;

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
  const summary = el("p", { id: "controls-scenario-summary", class: "muted small" });
  const reproduction = el(
    "p",
    { class: "controls-reproduction small", role: "status" },
  );
  const reproductionText = [
    el("strong", {}, "Published study recording."),
    " This regenerates a recording from the M2 study. It is a reproduction, not new evidence. ",
    el("a", { href: M2_REPORT, target: "_blank", rel: "noopener" }, "Read the M2 report"),
  ];

  // --------------------------------------------------------------- faults

  const startTime = el("strong", { class: "num" });
  const startLine = el("p", { class: "controls-start" });
  const startHint = el("p", { class: "muted small" }, "Estimates before that moment stay the same.");

  const secondsHelp = `Use a duration from 0.2 to ${DURATION_S} s.`;
  const duration = (id: string, label: string) =>
    numberField({ id, label, min: 0.2, max: DURATION_S, value: FAULT_SECONDS, hideLabel: true, help: secondsHelp });
  const dropFor = duration("controls-drop-seconds", "Seconds without GPS");
  const offsetFor = duration("controls-offset-seconds", "Seconds of offset");

  const first = PRESETS.flatMap((preset) => preset.offsets)[0]!;
  const metersHelp = `Use a distance from \u2212${MAX_OFFSET_M} to ${MAX_OFFSET_M} m.`;
  const axis = (id: string, label: string, value: number) =>
    numberField({ id, label, unit: "m", min: -MAX_OFFSET_M, max: MAX_OFFSET_M, value, help: metersHelp });
  const east = axis("controls-east", "East", first.dx);
  const north = axis("controls-north", "North", first.dy);
  const vectorText = el("p", { class: "controls-vector-text small" });
  const showVector = (dx: number, dy: number) => {
    vectorText.textContent = describeOffset(dx, dy);
  };
  const pad = offsetPad((dx, dy) => {
    east.write(dx);
    north.write(dy);
    showVector(dx, dy);
    clearRefusal();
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

  const said = el("p", { class: "controls-said", role: "status", tabindex: -1 });
  const undoButton = el("button", { class: "btn", type: "button", onclick: undo }, "Undo");
  const playButton = el("button", { class: "btn", type: "button", onclick: watchIt }, "Play from here");
  const saidButtons = el("div", { class: "controls-said-buttons", hidden: true }, playButton, undoButton);
  const saidBox = el("div", { class: "controls-said-box" }, said, saidButtons);
  /** The last change made here, kept only while the faults still match it. */
  let last: { before: Faults; afterKey: string } | null = null;

  function say(message: string, change: typeof last = null, canPlay = false): void {
    last = change;
    // Blank first, so repeating the same message is still read out.
    said.textContent = "";
    said.textContent = message;
    saidBox.toggleAttribute("data-empty", message === "");
    undoButton.hidden = !change;
    playButton.hidden = !canPlay || app.store.get().playing;
    saidButtons.hidden = undoButton.hidden && playButton.hidden;
    if (message) saidBox.scrollIntoView({ block: "nearest" });
  }

  /** Drops a message that no longer applies, but never one that can be undone. */
  function clearRefusal(): void {
    if (!last && said.textContent) say("");
  }

  function setFaults(faults: Faults, message: string, canPlay: boolean): void {
    const before = { outages: spec().outages, offsets: spec().offsets };
    last = null;
    app.setSpec(faults);
    say(message, { before, afterKey: faultKey(spec()) }, canPlay);
  }

  function apply(edit: FaultEdit): void {
    if (edit.faults) setFaults(edit.faults, edit.message, true);
    else say(edit.message);
  }

  function undo(): void {
    if (!last) return;
    const { before } = last;
    last = null;
    app.setSpec(before);
    say("Undone.");
    said.focus({ preventScroll: true });
  }

  function watchIt(): void {
    app.play();
    said.focus({ preventScroll: true });
  }

  function add(durationS: number | "one fix"): void {
    const vector = readVector();
    if (!vector) return (east.read() === null ? east : north).input.focus();
    if (vector.dx === 0 && vector.dy === 0) {
      say("The shift is 0 m, so nothing would change. Drag the handle or type a distance.");
      return;
    }
    apply(addOffset(spec(), nextFixUs(app.store.get().timeS), durationS, vector.dx, vector.dy));
  }

  const dropButton = el("button", { class: "btn btn-primary", type: "button" }, "Drop GPS");
  dropButton.addEventListener("click", () => {
    const durationS = dropFor.read();
    if (durationS === null) return dropFor.input.focus();
    apply(dropGps(spec(), nextFixUs(app.store.get().timeS), durationS));
  });
  const spikeButton = el("button", { class: "btn btn-primary", type: "button" }, "Add a spike");
  spikeButton.addEventListener("click", () => add("one fix"));
  const offsetButton = el("button", { class: "btn btn-primary", type: "button" }, "Add an offset");
  offsetButton.addEventListener("click", () => {
    const durationS = offsetFor.read();
    if (durationS === null) return offsetFor.input.focus();
    add(durationS);
  });
  const clearButton = el("button", { class: "btn", type: "button" }, "Clear faults");
  clearButton.addEventListener("click", () => {
    if (listFaults(spec()).length === 0) say("There are no faults to clear.");
    else setFaults({ outages: [], offsets: [] }, "All GPS faults cleared.", false);
  });

  const action = (button: HTMLElement, ...rest: (Node | string)[]) =>
    el("div", { class: "controls-action" }, button, el("div", { class: "controls-action-rest" }, ...rest));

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
    help: "Use a whole number, 0 or higher.",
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
    el("button", { class: "btn num", type: "button", value: seed, onclick: () => setSeed(seed) }, String(seed));
  const picks = [pick(DEVELOPMENT_SEED), ...M2_SEEDS.map(pick)];

  const resetButton = el("button", { class: "btn controls-reset", type: "button" }, "Reset to defaults");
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
  const resetSaid = el("p", { class: "small", role: "status" });

  // --------------------------------------------------------------- layout

  const section = (title: string, note: HTMLElement | null, open: boolean, ...children: Node[]) =>
    el(
      "details",
      { class: "controls-section", open },
      el(
        "summary",
        {},
        el("h3", {}, title),
        note,
        svg(
          "svg",
          { viewBox: "0 0 16 16", width: 16, height: 16, "aria-hidden": "true" },
          svg("path", { d: "M3 5.5 8 10.5 13 5.5", fill: "none", stroke: "currentColor", "stroke-width": 2 }),
        ) as unknown as Node,
      ),
      el("div", { class: "controls-body" }, ...children),
    );
  const noiseNote = el("span", { class: "controls-note" });
  const seedNote = el("span", { class: "controls-note num" });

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
    section(
      "Break the GPS",
      null,
      true,
      el("div", {}, startLine, startHint),
      action(dropButton, "for", dropFor.label, dropFor.input, "s"),
      dropFor.error,
      el(
        "div",
        { class: "controls-shift", role: "group", "aria-label": "Shift the reported position" },
        el("p", {}, "Or shift where GPS says the robot is:"),
        el(
          "div",
          { class: "controls-vector" },
          pad.node,
          el("div", { class: "field" }, east.label, east.input),
          el("div", { class: "field" }, north.label, north.input),
          vectorText,
        ),
        east.error,
        north.error,
        action(spikeButton, "for one fix"),
        action(offsetButton, "for", offsetFor.label, offsetFor.input, "s"),
        offsetFor.error,
      ),
      saidBox,
      clearButton,
    ),
    section(
      "Sensor noise",
      noiseNote,
      false,
      el(
        "p",
        { class: "muted small" },
        "These change the simulated sensors. Each GPS, wheel and gyro reading reports its noise (a standard deviation) squared as its variance, as in the project's generator. The filter's tuning file never changes.",
      ),
      ...NOISE.map(({ key }) => noise[key].node),
      el("p", { class: "muted small" }, "The filter is never told the true bias. It has to estimate it."),
    ),
    section(
      "Seed",
      seedNote,
      false,
      el("p", { class: "muted small" }, "The seed picks the random noise. The same seed always gives the same recording."),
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
        el("p", { id: "controls-consumed", class: "small" }, "Consumed M2 study seeds, already evaluated"),
        ...picks.slice(1),
      ),
    ),
    el("div", { class: "controls-foot" }, resetButton, resetSaid),
  );
  root.append(panel);

  // -------------------------------------------------------------- updates

  stops.push(
    app.store.watch(
      (s) => nextFixUs(s.timeS),
      (startUs) => {
        if (canStartFault(startUs)) {
          startTime.textContent = `${toSeconds(startUs).toFixed(1)} s`;
          if (!startTime.isConnected) startLine.replaceChildren("Faults start at the next fix, ", startTime);
        } else startLine.textContent = "The playhead is at the end. Move it back to add a fault.";
        startHint.hidden = !canStartFault(startUs);
      },
    ),
    app.store.watch(
      (s) => s.playing,
      (playing) => {
        if (playing) playButton.hidden = true;
        saidButtons.hidden = undoButton.hidden && playButton.hidden;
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

        const isStudy = isM2Recording(current, DEFAULT_SPEC, PRESETS, M2_SEEDS);
        if (isStudy !== reproduction.hasChildNodes()) reproduction.replaceChildren(...(isStudy ? reproductionText : []));

        const noiseChanged = NOISE.some(({ key }) => current[key] !== DEFAULT_SPEC[key]);
        noiseNote.textContent = noiseChanged ? "Changed" : "Default";
        // Faults edited elsewhere, such as on the timeline, end the message.
        if (last && faultKey(current) !== last.afterKey) last = null;
        clearRefusal();
        resetSaid.textContent = "";
      },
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
  say("");

  return {
    destroy() {
      for (const stop of stops) stop();
      pad.destroy();
      panel.remove();
    },
  };
}
