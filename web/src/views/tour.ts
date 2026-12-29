import "../styles/tour.css";
import { mountChart } from "../charts/charts.ts";
import type { App, Mounted } from "../core/app.ts";
import { DEFAULT_SPEC, M2_SEEDS, PRESETS } from "../core/config.ts";
import { GPS_STATUS, METHODS } from "../core/contract.ts";
import type { AppState, PathId, RunResult, ScenarioSpec } from "../core/contract.ts";
import { isM2Recording, matchingPreset } from "../core/scenario.ts";
import { M2_FAILURE, docUrl } from "../data/published.ts";
import type { DocName } from "../data/published.ts";
import type { Cited, Figure, TourStep, TourTrack } from "../data/tour.ts";
import {
  MAIN_TRACK,
  SIDE_TRACK,
  TOUR_PRESET,
  TRACKS,
  digitsOf,
  liveText,
  shownText,
  verdictAt,
} from "../data/tour.ts";
import { createStage } from "../scene/stage.ts";
import { el, svg } from "../ui/dom.ts";
import { IDENTITY } from "../ui/identity.ts";
import { pathKey } from "../ui/readouts.ts";
import { mountTimeline } from "../ui/timeline.ts";
import { isOpening } from "./opening.ts";

/** Everything the tour changes and puts back when the visitor leaves. */
type Saved = Pick<
  AppState,
  "spec" | "result" | "phase" | "timeS" | "speed" | "visible" | "showEllipses" | "showGps" | "camera" | "followed" | "focus"
>;

const PATHS: readonly PathId[] = ["truth", ...METHODS];
/** Drawing height in px. Tall enough for a grid line at each power of ten. */
const CHART_HEIGHT = 132;
const EPSILON_S = 1e-6;
/** The figures change at most this often while playing, in ms. */
const FIGURE_PERIOD_MS = 80;

const live = () => el("span", { class: "tag-live" }, "Live demo");
const study = () => el("span", { class: "tag-study" }, "Published study");
const docLink = (doc: DocName) => el("a", { href: docUrl(doc), target: "_blank", rel: "noreferrer" }, doc);
/** Keeps a number and its unit on one line. */
const keepUnits = (text: string) => text.replace(/(\d) (?=(s|m|rad\/s)\b)/g, "$1\u00a0");
/** "at 45 s", "at 44.8 s": hundredths only where they matter. */
const at = (timeS: number) => `at ${Number(timeS.toFixed(2))} s`;

const isTourRun = (spec: ScenarioSpec, seed: number) =>
  spec.seed === seed &&
  isM2Recording(spec, DEFAULT_SPEC, PRESETS, M2_SEEDS) &&
  matchingPreset(spec, PRESETS)?.id === TOUR_PRESET;

type Mark = "used" | "rejected" | "lost" | "shifted";
const MARKS: Record<Mark, { name: string; short: string }> = {
  used: { name: "Fix used", short: "Used" },
  rejected: { name: "Fix rejected", short: "Rejected" },
  lost: { name: "Fix lost in the outage", short: "Lost" },
  shifted: { name: "Shifted fix, arrow points to where it should be", short: "Shifted, arrow to true spot" },
};

/** Kinds of GPS marks that a step adds to the track. A step that stands still at the end shows them all. */
function marksIn({ recording, methods }: RunResult, { fromS, toS, followed = "gated" }: TourStep): Mark[] {
  const fromUs = fromS === toS ? 0 : fromS * 1e6;
  const within = (tUs: number) => tUs >= fromUs && tUs <= toS * 1e6;
  const { gps } = methods[followed].run;
  const decided = (status: number) => gps.tUs.some((tUs, i) => within(tUs) && gps.status[i] === status);
  const has = (kind: string) => recording.fixes.some((fix) => fix.kind === kind && within(fix.tUs));
  const present: Record<Mark, boolean> = {
    used: decided(GPS_STATUS.ACCEPTED),
    rejected: decided(GPS_STATUS.REJECTED),
    lost: has("removed"),
    shifted: has("offset"),
  };
  return (Object.keys(MARKS) as Mark[]).filter((id) => present[id]);
}

/** The same shapes as on the track. */
function markKey(id: Mark): SVGElement {
  const wide = id === "shifted" ? 26 : 16;
  return svg(
    "svg",
    { class: `tour-mark tour-mark-${id}`, viewBox: `0 0 ${wide} 16`, width: wide, height: 16, "aria-hidden": "true" },
    id === "rejected" ? svg("path", { d: "M3 3 13 13M13 3 3 13" }) : svg("circle", { cx: 8, cy: 8, r: 5.5 }),
    (id === "used" || id === "shifted") && svg("circle", { class: "tour-mark-dot", cx: 8, cy: 8, r: 2 }),
    id === "shifted" && svg("path", { class: "tour-mark-arrow", d: "M15.5 8H20M20 4.5 25 8 20 11.5Z" }),
  );
}

const keyItem = (picture: SVGElement, name: string, short: string) =>
  el(
    "li",
    {},
    picture as unknown as Node,
    el("span", { class: "tour-long" }, name),
    el("span", { class: "tour-short", "aria-hidden": "true" }, short),
  );

/** Guided walk through the M2 failure in which the gate rejects good GPS. */
export function mountTour(root: HTMLElement, app: App): Mounted {
  const { store } = app;
  const { spec, result, phase, timeS, speed, visible, showEllipses, showGps, camera, followed, focus } = store.get();
  const saved: Saved = { spec, result, phase, timeS, speed, visible, showEllipses, showGps, camera, followed, focus };
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  let track: TourTrack = MAIN_TRACK;
  let index = 0;
  /** Set when a step should start as soon as its recording has been replayed. */
  let startWhenReady = true;
  let keepRecording = false;
  let destroyed = false;
  const step = (): TourStep => track.steps[index]!;
  /** The finished run, or null while the tour's recording is not the one shown. */
  const run = (state: AppState = store.get()): RunResult | null =>
    state.result && isTourRun(state.result.recording.spec, track.seed) ? state.result : null;

  // ---------------------------------------------------------------- layout

  const stage = el("div", { class: "tour-stage" });
  const key = el("ul", { class: "tour-key", "aria-label": "What the track shows" });
  const view = el("div", { class: "tour-view" }, key, stage);

  const place = el("button", {
    class: "tour-place",
    type: "button",
    "aria-expanded": "false",
    "aria-controls": "tour-steps",
    onclick: () => showList(!story.hidden),
  });
  const list = el("div", { class: "tour-list", id: "tour-steps", hidden: true });
  const heading = el("h2", { class: "tour-heading", tabindex: "-1" });
  const text = el("p", { class: "tour-text" });
  const facts = el("p", { class: "tour-facts" });
  const figures = el("div", { class: "tour-figures" });
  /** The published figures' reports, right under them and above the live chart. */
  const source = el("p", { class: "tour-source" });
  const chartBox = el("div");
  const chartArea = el("div", { class: "tour-chart" }, el("p", { class: "tour-chart-tag" }, live()), chartBox);
  const note = el("p", { class: "tour-note" });
  const seeds = seedTable();
  const openLab = el("button", { class: "btn", type: "button", onclick: openInLab }, "Open this moment in the Lab");
  const story = el("div", { class: "tour-story" }, heading, text, figures, source, chartArea, seeds, note, facts, openLab);
  const provenance = el("p", { class: "tour-provenance" });
  /** Out of view only while the card is scrolled to its end. */
  const cardEnd = el("div", { class: "tour-card-end", "aria-hidden": "true" });
  const card = el(
    "section",
    { class: "tour-card", "aria-label": "Guided tour" },
    el("div", { class: "tour-head" }, el("h1", { class: "tour-title" }, "Why the gate rejects good GPS"), place),
    list,
    story,
    provenance,
    cardEnd,
  );

  const back = el("button", { class: "btn", type: "button", onclick: () => go(index - 1) }, "Back");
  const replay = el("button", { class: "btn", type: "button", onclick: playStep });
  const next = el("button", { class: "btn btn-primary", type: "button", onclick: goOn });
  const nav = el("nav", { class: "tour-nav", "aria-label": "Tour steps" }, back, replay, next);
  const timeline = el("div", { class: "tour-timeline" });
  const announcer = el("div", { class: "visually-hidden", "aria-live": "polite" });
  const tour = el("div", { class: "tour" }, view, card, nav, timeline, announcer);
  root.append(tour);

  // ----------------------------------------------------------------- steps

  let chart: Mounted | null = null;
  let chartKey = "";
  let readers: ((state: AppState) => void)[] = [];

  function showStep(options: { announce: boolean }): void {
    const { heading: title, text: prose, facts: sources, paths, figures: items, chart: wanted, note: remark } = step();
    const last = index === track.steps.length - 1;
    showList(false);
    place.textContent =
      track.id === "main" ? `Step ${index + 1} of ${track.steps.length}` : `Side trip ${index + 1} of ${track.steps.length}`;
    heading.textContent = title;
    text.textContent = keepUnits(prose);
    const docs = [...new Set(sources.map((s) => s.doc))];
    facts.replaceChildren(study(), " Facts in the text: ", ...docs.flatMap((doc, i) => [i > 0 ? ", " : "", docLink(doc)]));
    facts.hidden = docs.length === 0;

    readers = [];
    figures.hidden = source.hidden = items.length === 0;
    figures.replaceChildren();
    if (items.length > 0) showFigures(items);
    // The last step has the published results of all three runs instead.
    seeds.hidden = items.length > 0;
    note.hidden = !remark;
    note.textContent = remark ?? "";

    showKey();
    // The same chart stays in place from step to step, so it does not flicker.
    const id = wanted ? `${wanted.id} ${wanted.methods.join()}` : "";
    if (id !== chartKey) {
      chart?.destroy();
      chart = wanted && mountChart(chartBox, app, { chart: wanted.id, methods: wanted.methods, height: CHART_HEIGHT });
      chartKey = id;
    }
    chartArea.hidden = !wanted;

    back.disabled = index === 0;
    next.textContent = !last ? "Next" : track.id === "main" ? "Side trip: seed 70001" : "Back to the main tour";
    replay.hidden = step().fromS === step().toS;

    store.set({
      focus: stepFocus(),
      visible: {
        truth: paths.includes("truth"),
        dr: paths.includes("dr"),
        ekf: paths.includes("ekf"),
        gated: paths.includes("gated"),
      },
      showEllipses: true,
      showGps: true,
      camera: "orbit",
      followed: step().followed ?? "gated",
    });
    card.scrollTop = 0;
    // On phones the card scrolls with the page, under the stage.
    if (options.announce && root.getBoundingClientRect().top < 0) root.scrollIntoView();
    if (options.announce) announcer.textContent = `${place.textContent}. ${title}. ${prose}`;
    startWhenReady = true;
    startStep();
    readFigures();
  }

  /** Names the lines on the track, and the marks that this step adds to it. */
  function showKey(): void {
    const shown = PATHS.filter((id) => step().paths.includes(id));
    const found = run();
    const marks = found ? marksIn(found, step()) : [];
    key.dataset.count = String(shown.length);
    key.replaceChildren(
      ...shown.map((id) => keyItem(pathKey(id, IDENTITY[id].onTarmac), IDENTITY[id].name, IDENTITY[id].short)),
      ...marks.map((id) => keyItem(markKey(id), MARKS[id].name, MARKS[id].short)),
    );
  }

  /** Moves to a step. Focus stays on the button used, unless it is now switched off. */
  function go(to: number, focusHeading = false): void {
    if (to < 0 || to >= track.steps.length) return;
    app.pause();
    index = to;
    showStep({ announce: true });
    const active = document.activeElement;
    if (focusHeading || active === document.body || (active instanceof HTMLButtonElement && (active.disabled || active.hidden))) {
      heading.focus({ preventScroll: true });
    }
  }

  /** The main button: the next step, or over to the other track after the last. */
  function goOn(): void {
    if (index < track.steps.length - 1) go(index + 1);
    else if (track.id === "main") changeTrack("side", 0);
    else changeTrack("main", MAIN_TRACK.steps.length - 1);
  }

  function changeTrack(id: TourTrack["id"], to: number): void {
    app.pause();
    if (track.id !== id) {
      // Both at once, since loading tells every listener straight away.
      track = TRACKS[id];
      index = to;
      app.loadPreset(app.presetById(TOUR_PRESET), track.seed);
    }
    go(to, true);
  }

  /** The step's own framing, or a new copy of it, which the camera eases to. */
  const stepFocus = () => ({ ...step().focus });
  const inStep = (timeS: number) => timeS >= step().fromS - EPSILON_S && timeS <= step().toS + EPSILON_S;

  function startStep(): void {
    if (!startWhenReady) return;
    if (!run()) {
      app.seek(step().fromS);
      return;
    }
    startWhenReady = false;
    if (reducedMotion.matches || step().fromS === step().toS) app.seek(step().toS);
    else playStep();
  }

  function playStep(): void {
    startWhenReady = false;
    app.pause();
    app.seek(step().fromS);
    store.set({ speed: step().speed });
    if (run()) app.play();
  }

  function openInLab(): void {
    keepRecording = true;
    store.set({ view: "lab", playing: false });
  }

  // --------------------------------------------------------------- the list

  function showList(open: boolean): void {
    list.hidden = !open;
    story.hidden = open;
    place.setAttribute("aria-expanded", String(open));
    if (!open) return;
    list.replaceChildren(listOf(MAIN_TRACK), el("p", { class: "tour-list-side" }, "Side trip: seed 70001"), listOf(SIDE_TRACK));
  }

  const listOf = (which: TourTrack) =>
    el(
      "ol",
      {},
      ...which.steps.map((item, i) =>
        el(
          "li",
          {},
          el(
            "button",
            {
              type: "button",
              "aria-current": which === track && i === index ? "step" : null,
              onclick: () => changeTrack(which.id, i),
            },
            item.heading,
          ),
        ),
      ),
    );

  // --------------------------------------------------------------- figures

  /** Live value and published value side by side, the first one large. */
  function showFigures(items: readonly Figure[]): void {
    const anyPublished = items.some((item) => item.published);
    const docs = [...new Set(items.flatMap((item) => item.published?.doc ?? []))];
    // Values that follow the playhead share one time, shown under the tags.
    const follows = items.some((item) => item.follows);
    const now = el("span", { class: "tour-when" });
    let shownTime = -1;
    if (follows) {
      readers.push(({ timeS }) => {
        const rounded = Math.round(timeS * 100) / 100;
        if (rounded === shownTime) return;
        shownTime = rounded;
        now.textContent = at(rounded);
      });
    }
    const rows = items.map((item, i) => figureRow(item, i === 0, anyPublished));
    const table = el(
      "table",
      { class: "tour-table" },
      el("caption", { class: "visually-hidden" }, "Values from the live run beside the published ones"),
      el(
        "thead",
        {},
        el(
          "tr",
          {},
          el("td", {}),
          el("th", { scope: "col" }, live(), follows && now),
          anyPublished && el("th", { scope: "col" }, study(), items.some((item) => item.follows && item.published) && el("span", { class: "tour-when" }, at(step().toS))),
        ),
      ),
      el("tbody", {}, ...rows),
    );
    figures.append(table);
    const links = docs.flatMap((doc, i) => [i > 0 ? ", " : "", docLink(doc)]);
    if (anyPublished) source.replaceChildren(`Seed ${track.seed}. Published values from `, ...links, ".");
    else source.textContent = `Seed ${track.seed}. The reports give no matching values for this run.`;
  }

  function figureRow(item: Figure, lead: boolean, anyPublished: boolean): HTMLElement {
    const value = el("span", { class: "tour-value num" });
    const digits = item.published ? digitsOf(item.published.text) : (item.digits ?? 2);
    let shown = "";
    readers.push((state) => {
      const found = run(state);
      // A decision has no value until its fix arrives.
      const early = !item.follows && state.timeS < item.atS - EPSILON_S;
      const timeS = item.follows ? state.timeS : item.atS;
      const raw = found && !early ? item.read(found, timeS) : null;
      const now = raw === null ? (found ? "not yet" : "\u2026") : typeof raw === "string" ? raw : liveText(raw, digits);
      if (now !== shown) {
        shown = now;
        value.textContent = now;
        value.toggleAttribute("data-waiting", raw === null);
      }
    });
    const isNis = item.label.startsWith("NIS");
    return el(
      "tr",
      { "data-lead": lead },
      el("th", { scope: "row" }, keepUnits(item.label), item.unit && el("span", { class: "tour-unit" }, ` (${item.unit})`), isNis && " ", isNis && verdict(item.atS)),
      el("td", {}, value),
      anyPublished &&
        el(
          "td",
          {},
          item.published
            ? el("span", { class: "tour-value num" }, shownText(item.published.text))
            : el("span", { class: "muted" }, "not given"),
        ),
    );
  }

  /** The gate's decision in words, once the fix has arrived. */
  function verdict(atS: number): HTMLElement {
    const node = el("span", { class: "tour-verdict" });
    let shown = "";
    readers.push((state) => {
      const found = run(state);
      const word = found && state.timeS >= atS - EPSILON_S ? (verdictAt(found, atS) ?? "") : "";
      if (word === shown) return;
      shown = word;
      node.dataset.verdict = word;
      node.textContent = word && `${word[0]!.toUpperCase()}${word.slice(1)}`;
    });
    return node;
  }

  // --------------------------------------------------------------- mounting

  const parts: Mounted[] = [
    createStage(stage, app, { panes: [{ id: "tour", label: "", methods: METHODS }] }),
    mountTimeline(timeline, app, { readOnly: true }),
  ];

  let lastMs = -Infinity;
  let queued = 0;
  /** True from a jump to 0 s at the end of the recording until the task ends. */
  let restarted = false;
  const readFigures = () => {
    clearTimeout(queued);
    queued = 0;
    lastMs = performance.now();
    const state = store.get();
    for (const read of readers) read(state);
  };

  const stops = [
    store.subscribe((state, previous) => {
      if (destroyed) return;
      const newRun = state.result !== previous.result;
      if (newRun) startStep();
      // Playback overshoots the end of a step by part of a frame.
      const { toS } = step();
      const ends = state.playing && previous.timeS < toS && state.timeS >= toS && toS < 60;
      // Away from the step's part of the recording the robot is elsewhere, so
      // the camera shows the whole track until the playhead comes back.
      if (!ends && inStep(state.timeS) !== inStep(previous.timeS)) {
        queueMicrotask(() => {
          if (destroyed) return;
          const inside = inStep(store.get().timeS);
          if (inside !== (store.get().focus !== null)) store.set({ focus: inside ? stepFocus() : null });
        });
      }
      // At the end of the recording, play goes back to 0 s and starts in one
      // go. In a step that ends there it should mean this step again.
      if (previous.timeS >= 60 && state.timeS === 0 && toS === 60 && step().fromS < 60) {
        restarted = true;
        queueMicrotask(() => (restarted = false));
      }
      if (restarted && state.playing && !previous.playing) {
        restarted = false;
        queueMicrotask(() => !destroyed && playStep());
      }
      if (state.timeS !== previous.timeS || newRun) {
        const wait = state.playing ? FIGURE_PERIOD_MS - (performance.now() - lastMs) : 0;
        if (wait <= 0) readFigures();
        else if (queued === 0) queued = window.setTimeout(readFigures, wait);
      }
      // Stop at the end of the step. Pressing play again carries on from there.
      if (ends) {
        // After the other listeners have run, so none is left with a stale time.
        queueMicrotask(() => {
          if (destroyed) return;
          app.pause();
          app.seek(toS);
        });
      }
    }),
    // A reset after an error loads another recording; bring the tour's back.
    store.watch(
      (s) => s.phase === "ready" && !isTourRun(s.spec, track.seed),
      (lost) => {
        if (!lost) return;
        queueMicrotask(() => {
          if (destroyed) return;
          startWhenReady = true;
          app.loadPreset(app.presetById(TOUR_PRESET), track.seed);
        });
      },
    ),
    store.watch(
      (s) => run(s) !== null,
      (ready) => {
        showKey();
        replay.disabled = !ready;
        openLab.disabled = !ready;
        provenance.replaceChildren(
          live(),
          ready
            ? ` The C++ filter just replayed seed ${track.seed} of the M2 study here. That reproduces a published run; it is not new evidence.`
            : " Waiting for the C++ filter to replay this recording.",
        );
      },
    ),
    store.watch(
      (s) => s.playing,
      () => {
        replay.textContent = "Replay step";
        readFigures();
      },
    ),
  ];

  const onKey = (event: KeyboardEvent) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    if (event.defaultPrevented || event.repeat || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    // The timeline, the 3D view and form fields use these keys themselves.
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("input, select, textarea, [role=slider], [role=application], [role=tablist], .shell-header")) return;
    event.preventDefault();
    go(index + (event.key === "ArrowRight" ? 1 : -1));
  };
  document.addEventListener("keydown", onKey);

  // A fade at the foot of the card says that there is more below.
  const more = new IntersectionObserver(([entry]) => card.toggleAttribute("data-more", !entry!.isIntersecting), {
    root: card,
  });
  more.observe(cardEnd);

  if (!isTourRun(spec, track.seed)) app.loadPreset(app.presetById(TOUR_PRESET), track.seed);
  showStep({ announce: false });

  return {
    destroy() {
      destroyed = true;
      clearTimeout(queued);
      document.removeEventListener("keydown", onKey);
      more.disconnect();
      for (const stop of stops) stop();
      chart?.destroy();
      for (const part of parts) part.destroy();
      tour.remove();
      leave();
    },
  };

  /** Puts the visitor's own recording and view settings back. */
  function leave(): void {
    const { spec: own, result: before, phase: was, timeS: then, ...look } = saved;
    if (keepRecording) {
      // The Lab opens on this moment, with a camera that follows the robot.
      const { ekf, gated } = store.get().visible;
      const visible = { ...look.visible, truth: true, ekf: ekf || look.visible.ekf, gated: gated || look.visible.gated };
      store.set({ ...look, visible, camera: "chase", followed: step().followed ?? "gated", focus: null });
      return;
    }
    // With no recording of the visitor's own to return to, Compare goes on from here.
    if (store.get().view === "compare" && isOpening(own) && run()) {
      store.set({ ...look, focus: null, playing: false });
      return;
    }
    const intact = was === "ready" && before?.recording.spec === own;
    store.set({ ...look, spec: own, timeS: then, playing: false });
    if (intact) store.set({ result: before, phase: "ready", error: null });
    else app.runNow();
  }
}

/** The three published runs of this case. Nothing here comes from the live run. */
function seedTable(): HTMLElement {
  const columns: [string, (row: (typeof M2_FAILURE)[number]) => Pick<Cited, "text">][] = [
    ["Seed", (row) => row.seed],
    ["Shifted fixes accepted, of 25", (row) => row.offsetAccepted],
    ["Final error, gated (m)", (row) => row.gatedFinal],
    ["Final error, basic (m)", (row) => row.ekfFinal],
  ];
  return el(
    "div",
    {},
    el("p", { class: "tour-source" }, study(), " All three runs of this case, from ", docLink("m2_results.md"), "."),
    el(
      "table",
      { class: "tour-seeds" },
      el("caption", { class: "visually-hidden" }, "Published results of the early dropout with offset return case"),
      el("thead", {}, el("tr", {}, ...columns.map(([name]) => el("th", { scope: "col" }, name)))),
      el(
        "tbody",
        {},
        ...M2_FAILURE.map((row) =>
          el("tr", {}, ...columns.map(([, pick], i) => (i === 0 ? el("th", { scope: "row" }, pick(row).text) : el("td", { class: "num" }, pick(row).text)))),
        ),
      ),
    ),
  );
}
