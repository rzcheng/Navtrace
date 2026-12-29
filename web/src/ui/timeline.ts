import "../styles/timeline.css";
import type { App, Mounted } from "../core/app.ts";
import { DURATION_S } from "../core/app.ts";
import type { MethodId } from "../core/contract.ts";
import { DURATION_US, GPS_STATUS } from "../core/contract.ts";
import { el, svg } from "./dom.ts";
import { IDENTITY } from "./identity.ts";
import { mountFaultLane } from "./timeline-faults.ts";
import { FIX_COUNT, STEP_US, clockText, decisionsByFix, describeDecisions, neighbourFix, toSeconds } from "./timeline-model.ts";
import type { TimeScale } from "./timeline-strip.ts";
import { drawDecisions, drawRuler, timeScale } from "./timeline-strip.ts";

export interface TimelineOptions {
  /** Shows the faults without letting anyone edit them. Playback still works. */
  readOnly?: boolean;
}

const SPEEDS = [0.5, 1, 2, 4, 8];
const PAD_PX = 12;
/** A finger has to move this far sideways before it drags the playhead. */
const TOUCH_SLOP_PX = 6;
/** Half the width of the time flag on the playhead. */
const FLAG_HALF_PX = 20;
/** Ruler numbers closer than this to the flag make way for the time on it. */
const FLAG_CLEAR_PX = 30;
const LANES: readonly MethodId[] = ["ekf", "gated"];

const icon = (path: string) =>
  svg("svg", { viewBox: "0 0 20 20", width: 20, height: 20, fill: "currentColor", "aria-hidden": "true" }, svg("path", { d: path }));
const PLAY = "M5 3v14l12-7z";
const PAUSE = "M4 3h4.5v14H4zM11.5 3H16v14h-4.5z";
const TO_START = "M3 3h3v14H3zM17 3v14L7 10z";
const PREVIOUS = "M2.5 5H4v10H2.5zM14.6 3.4 8 10l6.6 6.6-1.9 1.9L4.2 10l8.5-8.5z";
const NEXT = "M17.5 5H16v10h1.5zM5.4 3.4 12 10l-6.6 6.6 1.9 1.9L15.8 10 7.3 1.500z";

/** Scrubber with play controls, GPS decision strips and editable fault blocks. */
export function mountTimeline(root: HTMLElement, app: App, options: TimelineOptions = {}): Mounted {
  const readOnly = options.readOnly === true;
  let scale: TimeScale = timeScale(1, PAD_PX, DURATION_US);
  const decisions: Record<string, Uint8Array | null> = { ekf: null, gated: null };

  // -------------------------------------------------------------- controls

  const step = (direction: -1 | 1) => {
    const { result, timeS } = app.store.get();
    const target = result && neighbourFix(result.methods.ekf.run.gps, timeS, direction);
    if (target === null) return;
    app.pause();
    app.seek(target);
  };
  const button = (label: string, path: string, run: () => void, mark?: SVGElement) =>
    el(
      "button",
      { class: "btn btn-icon timeline-button", type: "button", "aria-label": label, title: label, onclick: run },
      icon(path) as unknown as Node,
      mark,
    );
  // The ring that marks a GPS fix on the track.
  const fixMark = () =>
    svg(
      "svg",
      { class: "timeline-fix-mark", viewBox: "0 0 16 16", width: 16, height: 16, "aria-hidden": "true" },
      svg("circle", { cx: 8, cy: 8, r: 6 }),
      svg("circle", { cx: 8, cy: 8, r: 1.2 }),
    );
  const toStart = button("Jump to start", TO_START, () => app.seek(0));
  const previous = button("Previous GPS fix", PREVIOUS, () => step(-1), fixMark());
  const next = button("Next GPS fix", NEXT, () => step(1), fixMark());
  next.classList.add("timeline-next");
  const playIcon = svg("path", { d: PLAY });
  const playText = el("span", { class: "timeline-button-text" }, "Play");
  const play = el(
    "button",
    { class: "btn btn-primary timeline-play", type: "button", onclick: () => app.toggle() },
    svg("svg", { viewBox: "0 0 20 20", width: 20, height: 20, fill: "currentColor", "aria-hidden": "true" }, playIcon),
    playText,
  );

  const clock = el("span", { class: "timeline-clock-now" });
  const speedButtons = SPEEDS.map((speed) =>
    el("button", { class: "btn", type: "button", onclick: () => app.store.set({ speed }) }, `${speed}x`),
  );
  const speedSelect = el(
    "select",
    { "aria-label": "Playback speed", onchange: () => app.store.set({ speed: Number(speedSelect.value) }) },
    ...SPEEDS.map((speed) => el("option", { value: speed }, `${speed}x`)),
  );

  const legendMark = (path: string, color: string) =>
    svg("svg", { viewBox: "0 0 14 16", width: 14, height: 16, "aria-hidden": "true" }, svg("path", { d: path, stroke: color, "stroke-width": 1.6, fill: "none" }));
  const legend = el(
    "ul",
    { class: "timeline-legend", "aria-label": "GPS decision marks" },
    el("li", {}, legendMark("M2 4.500v7M7 4.500v7M12 4.500v7", "var(--ink)"), "Accepted"),
    el("li", {}, legendMark("M4 1l6 14M10 1L4 15", "var(--bad)"), "Rejected"),
    el("li", {}, legendMark("M1 4.500v7M13 4.500v7", "var(--ink)"), "No fix"),
  );

  // ---------------------------------------------------------------- lanes

  const ruler = el("canvas", { class: "timeline-canvas", "aria-hidden": "true" });
  const played = el("div", { class: "timeline-played" });
  const numbers = Array.from({ length: 13 }, (_, i) =>
    el("span", { class: "timeline-number", "data-minor": i % 2 === 1 }, String(i * 5)),
  );
  const slider = el(
    "div",
    {
      class: "timeline-road",
      role: "slider",
      tabindex: 0,
      "aria-label": "Time in the recording",
      "aria-valuemin": 0,
      "aria-valuemax": DURATION_S,
    },
    ruler,
    played,
    ...numbers,
  );
  const bands = el("div", { class: "timeline-bands" });
  const strips = LANES.map((id) => el("canvas", { class: "timeline-canvas timeline-strip", role: "img", "data-method": id }));
  const message = el("p", { class: "timeline-empty" });
  const stripArea = el("div", { class: "timeline-strips" }, bands, ...strips, message);
  const scrubArea = el("div", { class: "timeline-scrub" }, slider, stripArea);
  const faultLane = el("div", { class: "timeline-faults", role: "group", "aria-label": "GPS faults" });
  const flag = el("div", { class: "timeline-flag" });
  const playhead = el("div", { class: "timeline-playhead", "aria-hidden": "true" }, flag);
  const tip = el("div", { class: "timeline-tip", "aria-hidden": "true", hidden: true });
  const plot = el("div", { class: "timeline-plot" }, scrubArea, faultLane, playhead, tip);

  const laneName = (id: MethodId) =>
    el(
      "div",
      { class: "timeline-name" },
      el("span", { class: "timeline-long" }, IDENTITY[id].name),
      el("span", { class: "timeline-short" }, IDENTITY[id].short),
    );
  const names = el(
    "div",
    { class: "timeline-names", "aria-hidden": "true" },
    el("div", { class: "timeline-name timeline-name-road" },
      el("span", { class: "timeline-long" }, "Time (s)"),
      el("span", { class: "timeline-short" }, "Time"),
    ),
    ...LANES.map(laneName),
    el(
      "div",
      { class: "timeline-name timeline-name-faults" },
      el("span", { class: "timeline-long" }, "GPS faults"),
      el("span", { class: "timeline-short" }, "Faults"),
    ),
  );
  const live = el("div", { class: "visually-hidden", "aria-live": "polite" });

  const section = el(
    "section",
    { class: "timeline", "aria-label": "Timeline" },
    el(
      "div",
      { class: "timeline-bar" },
      el("div", { class: "timeline-transport", role: "group", "aria-label": "Playback" }, toStart, previous, play, next),
      el(
        "div",
        { class: "timeline-clock" },
        clock,
        el("span", {}, "s"),
      ),
      legend,
      el("div", { class: "timeline-speeds", role: "group", "aria-label": "Playback speed" }, ...speedButtons),
      el("div", { class: "timeline-speed-select" }, speedSelect),
    ),
    el("div", { class: "timeline-body" }, names, plot),
    live,
  );
  root.append(section);

  const showTip = (text: string, x: number) => {
    tip.textContent = text;
    tip.hidden = false;
    const half = tip.offsetWidth / 2;
    tip.style.left = `${Math.max(half, Math.min(scale.width - half, x))}px`;
  };
  const hideTip = () => {
    tip.hidden = true;
  };

  const faults = mountFaultLane({
    app,
    lane: faultLane,
    bands,
    readOnly,
    host: section,
    showTip,
    hideTip,
    announce: (text) => {
      live.textContent = text;
    },
    focusScrubber: () => slider.focus({ preventScroll: true }),
  });

  // ------------------------------------------------------------- scrubbing

  /** `moving` stays false until a finger proves it is not scrolling the page. */
  let scrub: { pointerId: number; x: number; y: number; moving: boolean; resume: boolean; from: number } | null = null;
  const timeAt = (clientX: number) => {
    const us = (clientX - plot.getBoundingClientRect().left - scale.pad) / scale.perUs;
    return Math.round(us / 1e4) / 100;
  };
  const startScrub = () => {
    if (!scrub) return;
    scrub.moving = true;
    slider.focus({ preventScroll: true });
    hideTip();
    app.pause();
  };
  scrubArea.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || scrub) return;
    event.preventDefault();
    const { playing, timeS } = app.store.get();
    scrub = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, moving: false, resume: playing, from: timeS };
    scrubArea.setPointerCapture(event.pointerId);
    if (event.pointerType === "touch") return;
    startScrub();
    app.seek(timeAt(event.clientX));
  });
  scrubArea.addEventListener("pointermove", (event) => {
    if (scrub?.pointerId !== event.pointerId) {
      if (event.pointerType === "mouse") hover(event);
      return;
    }
    const across = Math.abs(event.clientX - scrub.x);
    if (!scrub.moving && across >= TOUCH_SLOP_PX && across > Math.abs(event.clientY - scrub.y)) startScrub();
    if (scrub.moving) app.seek(timeAt(event.clientX));
  });
  const endScrub = (event: PointerEvent) => {
    if (scrub?.pointerId !== event.pointerId) return;
    const { moving, resume, from, x, y } = scrub;
    const still = Math.hypot(event.clientX - x, event.clientY - y) < 2 * TOUCH_SLOP_PX;
    const tapped = !moving && still && event.type === "pointerup";
    // The browser took the finger over to scroll, so nothing was meant here.
    if (moving && event.type === "pointercancel") app.seek(from);
    if (tapped) {
      startScrub();
      app.seek(timeAt(event.clientX));
    }
    scrub = null;
    if ((moving || tapped) && resume && app.store.get().timeS < DURATION_S) app.play();
  };
  scrubArea.addEventListener("pointerup", endScrub);
  scrubArea.addEventListener("pointercancel", endScrub);
  scrubArea.addEventListener("pointerleave", () => !scrub && hideTip());

  /** Names the fix under the mouse and what that filter did with it. */
  function hover(event: PointerEvent): void {
    const lane = event.target instanceof HTMLElement ? event.target.dataset.method : undefined;
    const status = lane ? decisions[lane] : null;
    if (!lane || !status) return hideTip();
    const index = Math.min(FIX_COUNT - 1, Math.max(0, Math.round((timeAt(event.clientX) * 1e6) / STEP_US)));
    const word =
      status[index] === GPS_STATUS.ACCEPTED ? "accepted" : status[index] === GPS_STATUS.REJECTED ? "rejected" : "no fix arrived";
    const us = index * STEP_US;
    showTip(`${toSeconds(us).toFixed(1)} s, ${IDENTITY[lane as MethodId].name}: ${word}`, scale.x(us));
  }

  slider.addEventListener("keydown", (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const { timeS } = app.store.get();
    const small = event.shiftKey ? 1 : 0.1;
    const moves: Record<string, number> = {
      ArrowLeft: timeS - small,
      ArrowDown: timeS - small,
      ArrowRight: timeS + small,
      ArrowUp: timeS + small,
      PageDown: timeS - 5,
      PageUp: timeS + 5,
      Home: 0,
      End: DURATION_S,
    };
    const target = moves[event.key];
    if (target === undefined) return;
    event.preventDefault();
    app.seek(Math.round(target * 100) / 100);
  });

  // Space plays and pauses, unless the focused element has its own use for it.
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== " " || event.repeat || event.defaultPrevented) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (target?.isContentEditable) return;
    if (target?.closest("a, button, input, select, textarea, summary, [role=button], [role=tab], [role=dialog]")) return;
    event.preventDefault();
    app.toggle();
  };
  document.addEventListener("keydown", onKey);

  // ------------------------------------------------------------- rendering

  const css = getComputedStyle(section);
  const token = (name: string) => css.getPropertyValue(name).trim();

  function drawStrips(): void {
    strips.forEach((canvas, i) => {
      const id = LANES[i]!;
      const colors = { accepted: IDENTITY[id].onPaper, rejected: token("--bad") };
      drawDecisions(canvas, scale, canvas.clientHeight, decisions[id] ?? null, colors);
    });
  }

  function placePlayhead(timeS: number): void {
    const x = scale.x(timeS * 1e6);
    playhead.style.transform = `translateX(${x}px)`;
    // The line stays at the true time; at either end its flag stops at the edge.
    const flagX = Math.max(FLAG_HALF_PX, Math.min(scale.width - FLAG_HALF_PX, x));
    flag.style.transform = `translateX(${flagX - x}px)`;
    played.style.transform = `scaleX(${x / scale.width})`;
    numbers.forEach((node, i) => {
      const covered = Math.abs(scale.x(i * 5e6) - flagX) < FLAG_CLEAR_PX;
      if (covered !== node.hasAttribute("data-covered")) node.toggleAttribute("data-covered", covered);
    });
  }

  function layout(): void {
    const width = plot.clientWidth;
    if (width === 0) return;
    scale = timeScale(width, PAD_PX, DURATION_US);
    drawRuler(ruler, scale, ruler.clientHeight, token("--paint"));
    numbers.forEach((node, i) => (node.style.left = `${scale.x(i * 5e6)}px`));
    drawStrips();
    faults.layout(scale);
    placePlayhead(app.store.get().timeS);
  }
  const observer = new ResizeObserver(layout);
  observer.observe(plot);
  layout();

  let shownTime = "";
  const stops = [
    app.store.watch((s) => s.timeS, (timeS) => {
      placePlayhead(timeS);
      const text = clockText(timeS);
      if (text === shownTime) return;
      shownTime = text;
      clock.textContent = text;
      flag.textContent = text;
      slider.setAttribute("aria-valuenow", text);
      slider.setAttribute("aria-valuetext", `${text} seconds`);
    }),
    app.store.watch((s) => s.playing, (playing) => {
      playIcon.setAttribute("d", playing ? PAUSE : PLAY);
      playText.textContent = playing ? "Pause" : "Play";
      play.title = playing ? "Pause (space)" : "Play (space)";
    }),
    app.store.watch((s) => s.speed, (speed) => {
      speedButtons.forEach((node, i) => node.setAttribute("aria-pressed", String(SPEEDS[i] === speed)));
      speedSelect.value = String(speed);
    }),
    app.store.watch(
      // After an error the last result belongs to other settings, so hide it.
      (s) => (s.phase === "error" ? null : s.result),
      (result) => {
        LANES.forEach((id, i) => {
          const status = result ? decisionsByFix(result.methods[id].run.gps) : null;
          decisions[id] = status;
          const text = status ? describeDecisions(status) : "no result yet.";
          strips[i]!.setAttribute("aria-label", `${IDENTITY[id].name}, live demo: ${text}`);
        });
        drawStrips();
      },
    ),
    app.store.watch(
      (s) => (s.phase === "error" ? "The filter did not run" : s.result ? "" : "Loading the filter"),
      (text) => {
        message.textContent = text;
        message.hidden = text === "";
        for (const node of [previous, next]) node.disabled = text !== "";
      },
    ),
  ];

  return {
    destroy() {
      for (const stop of stops) stop();
      faults.destroy();
      observer.disconnect();
      document.removeEventListener("keydown", onKey);
      section.remove();
    },
  };
}
