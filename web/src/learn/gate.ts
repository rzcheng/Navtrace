import "../styles/learn-gate.css";
import type { App, Mounted } from "../core/app.ts";
import { DEFAULT_SPEC, FILTER_CONF } from "../core/config.ts";
import type { Engine } from "../core/contract.ts";
import { GPS_STATUS, GRID_STEP_US } from "../core/contract.ts";
import type { Ellipse } from "../core/ellipse.ts";
import { covarianceEllipse } from "../core/ellipse.ts";
import { withPreset } from "../core/scenario.ts";
import { buildRecording } from "../sim/recording.ts";
import { el, svg } from "../ui/dom.ts";
import { fixed, meters, seconds } from "../ui/format.ts";
import { drawer, formula, sup, sym, symbolList } from "./equation.ts";

const PRESET = "dropout_offset";
/** Evaluated in the M2 study, so this replay only reproduces it. */
const SEED = 70002;
/** The first fix after the outage, and the first clean one after the fault. */
const MOMENTS_US = [40_000_000, 45_000_000] as const;
/** Size of the test fix's error before anyone drags it. */
const TEST_ERROR_M = 6;
/** Ground that always fits in the figure. The real 40.0 s fix must be inside. */
const FIELD_M = { width: 36, height: 23 };
const GRID_M = 5;
const MORPH_MS = 600;
/** NIS range of the log scale. Values beyond it stop at the end. */
const SCALE = { min: 0.01, max: 10_000 };

interface Point {
  x: number;
  y: number;
}

/** One gate decision. Points are meters from the predicted position. */
interface Moment {
  timeS: number;
  /** Innovation covariance S from the C++ replay, in m^2. */
  s: { xx: number; xy: number; yy: number };
  limit: number;
  gate: Ellipse;
  realFix: Point;
  truth: Point;
  nis: number;
  accepted: boolean;
}

let cached: Moment[] | null = null;

/** Replays the M2 recording through the gated C++ EKF and keeps two decisions. */
function replayMoments(app: App, engine: Engine): Moment[] {
  if (cached) return cached;
  const spec = withPreset({ ...DEFAULT_SPEC, seed: SEED }, app.presetById(PRESET));
  const { sensors, truth } = buildRecording(spec);
  const { gps } = engine.replay("gated", sensors, FILTER_CONF);
  cached = MOMENTS_US.map((tUs) => {
    const i = gps.tUs.indexOf(tUs);
    if (i < 0) throw new Error(`no GPS fix at ${tUs} us`);
    const s = { xx: gps.s00[i]!, xy: gps.s01[i]!, yy: gps.s11[i]! };
    const limit = gps.threshold[i]!;
    const realFix = { x: gps.rx[i]!, y: gps.ry[i]! };
    const k = tUs / GRID_STEP_US;
    return {
      timeS: tUs / 1e6,
      s,
      limit,
      gate: covarianceEllipse(s.xx, s.xy, s.yy, limit),
      realFix,
      // The predicted position is the fix minus the residual.
      truth: {
        x: truth.px[k]! - (gps.zx[i]! - realFix.x),
        y: truth.py[k]! - (gps.zy[i]! - realFix.y),
      },
      nis: gps.nis[i]!,
      accepted: gps.status[i] === GPS_STATUS.ACCEPTED,
    };
  });
  return cached;
}

/** r' S^-1 r for a 2 by 2 S. Only for fixes the reader places. */
function nisOf({ s }: Moment, r: Point): number {
  return (s.yy * r.x * r.x - 2 * s.xy * r.x * r.y + s.xx * r.y * r.y) / (s.xx * s.yy - s.xy * s.xy);
}

/** Two decimals, or more when rounding would hide which side of the limit it is. */
const nisText = (nis: number, limit: number) => fixed(nis, Math.abs(nis - limit) < 0.01 ? 5 : 2);

const apart = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** A rectangle on the screen, as its center and half its size, in pixels. */
interface Box extends Point {
  w: number;
  h: number;
}
const square = (p: Point, half: number): Box => ({ ...p, w: half, h: half });
const overlaps = (a: Box, b: Box) => Math.abs(a.x - b.x) < a.w + b.w && Math.abs(a.y - b.y) < a.h + b.h;

const along = (value: number) =>
  (100 * Math.log(clamp(value, SCALE.min, SCALE.max) / SCALE.min)) / Math.log(SCALE.max / SCALE.min);

/** Interactive explainer: the gate measures disagreement, not who is wrong. */
export function mountGate(root: HTMLElement, app: App): Mounted {
  const message = el("p", { class: "learn-gate-message", role: "status" }, "Running the C++ filter.");
  const body = el("div", { class: "learn-gate-body" }, message);
  const article = el(
    "article",
    { class: "learn-gate", "aria-labelledby": "learn-gate-title" },
    el("h2", { id: "learn-gate-title" }, "The gate sees disagreement, not who is wrong"),
    el(
      "p",
      {},
      "It rejects a fix that lands farther from the prediction than the filter expects. Here it accepted a bad fix and rejected a good one.",
    ),
    body,
  );
  root.append(article);

  let figure: Mounted | null = null;
  let timer = 0;
  const build = () => {
    if (figure || !app.engine) return;
    try {
      const moments = replayMoments(app, app.engine);
      const parts = createFigure(moments);
      body.replaceChildren(...parts.nodes);
      figure = parts;
    } catch (error) {
      console.error(error);
      message.textContent = "The C++ filter could not replay this recording, so there is nothing to show here.";
    }
  };
  const unwatch = app.store.watch(
    (s) => s.phase,
    (phase) => {
      if (figure) return;
      clearTimeout(timer);
      // Let the page paint before the replay.
      if (app.engine) timer = window.setTimeout(build, 0);
      else if (phase === "error") {
        message.textContent = "The C++ filter could not start here, so there is nothing to show.";
      }
    },
  );

  return {
    destroy() {
      unwatch();
      clearTimeout(timer);
      figure?.destroy();
      article.remove();
    },
  };
}

function createFigure(moments: Moment[]): Mounted & { nodes: Node[] } {
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let moment = moments[0]!;
  let gate = moment.gate;
  /** "test" and "real" are the two buttons; "moved" is a fix the reader placed. */
  let mode: "test" | "real" | "moved" = "test";
  // Six meters along the long axis of the uncertain gate, toward the lower right.
  const first = moments[0]!.gate.angle;
  const start = { x: TEST_ERROR_M * Math.cos(first), y: TEST_ERROR_M * Math.sin(first) };
  let fix: Point = start;
  let size = { width: 0, height: 0 };
  let perMeter = 1;
  let frame = 0;

  // --------------------------------------------------------------- the field

  const grid = svg("path", { class: "learn-gate-grid" });
  const region = svg("ellipse", { class: "learn-gate-region" });
  const regionLabel = svg("text", { class: "learn-gate-region-label" }, "Accepted inside");
  const miss = svg("line", { class: "learn-gate-miss" });
  const missLabel = svg("text", { class: "learn-gate-text" });
  const prediction = svg(
    "g",
    { class: "learn-gate-prediction" },
    svg("circle", { r: 7 }),
    svg("path", { d: "M-13 0H13M0 -13V13" }),
  );
  const predictionLabel = svg("text", { class: "learn-gate-text" }, "Predicted");
  const truthMark = svg("path", { class: "learn-gate-truth" });
  const truthLabel = svg("text", { class: "learn-gate-text" }, "Truth");
  const handle = svg(
    "g",
    {
      class: "learn-gate-fix",
      tabindex: 0,
      role: "slider",
      "aria-valuemin": 0,
      "aria-valuemax": Math.ceil(Math.hypot(FIELD_M.width, FIELD_M.height)),
    },
    svg("circle", { class: "learn-gate-hit", r: 30 }),
    svg("path", { class: "learn-gate-grip", d: "M-5 -24L0 -29L5 -24M-5 24L0 29L5 24M-24 -5L-29 0L-24 5M24 -5L29 0L24 5" }),
    svg("circle", { class: "learn-gate-focus", r: 19 }),
    svg("circle", { class: "learn-gate-disc", r: 11 }),
    svg("path", { class: "learn-gate-cross", d: "M-8 -8L8 8M8 -8L-8 8" }),
  );
  const fixLabel = svg("text", { class: "learn-gate-text" });
  const scaleBar = svg("path", { class: "learn-gate-scalebar" });
  const scaleLabel = svg("text", { class: "learn-gate-text" }, `${GRID_M} m`);
  const field = svg(
    "svg",
    { class: "learn-gate-field", role: "group", "aria-label": "GPS fix and gate around the predicted position" },
    grid,
    region,
    regionLabel,
    miss,
    prediction,
    predictionLabel,
    truthMark,
    truthLabel,
    missLabel,
    fixLabel,
    handle,
    scaleBar,
    scaleLabel,
  );
  const stage = el("div", { class: "learn-gate-stage" }, field);

  const toScreen = (p: Point): Point => ({
    x: size.width / 2 + p.x * perMeter,
    y: size.height / 2 - p.y * perMeter,
  });
  const put = (node: SVGElement, p: Point, dx = 0, dy = 0) => {
    const at = toScreen(p);
    node.setAttribute("transform", `translate(${at.x + dx} ${at.y + dy})`);
  };

  // ------------------------------------------------------------- the readout

  const nisValue = el("output", { class: "learn-gate-nis num" });
  const verdict = el("strong", { class: "learn-gate-verdict" });
  const marker = el("span", { class: "learn-gate-marker" });
  const limit = moment.limit;
  const ticks = [0.1, 1, 10, 100, 1000].map((v) =>
    el("span", { class: "learn-gate-tick num", style: { left: `${along(v)}%` } }, String(v)),
  );
  const gauge = el(
    "div",
    { class: "learn-gate-gauge", "aria-hidden": "true" },
    el("span", { class: "learn-gate-limit", style: { left: `${along(limit)}%` } }, `limit ${fixed(limit)}`),
    el(
      "div",
      { class: "learn-gate-bar" },
      el("span", { class: "learn-gate-over", style: { left: `${along(limit)}%` } }),
      marker,
    ),
    el("div", { class: "learn-gate-ticks" }, ...ticks),
  );
  const readout = el(
    "div",
    { class: "learn-gate-readout" },
    el("div", { class: "learn-gate-score" }, el("span", { class: "learn-gate-name" }, "NIS"), nisValue, verdict),
    gauge,
    whatHappened(moments),
  );
  /** Read out after a button press. Dragging is announced by the handle. */
  const announce = el("p", { class: "visually-hidden", role: "status" });

  // ------------------------------------------------------------ the controls

  const momentButtons = moments.map((m, i) =>
    el(
      "button",
      { class: "btn", type: "button", onclick: () => showMoment(m) },
      `${seconds(m.timeS)}, ${i === 0 ? "unsure" : "confident"}`,
    ),
  );
  const testButton = el("button", { class: "btn", type: "button", onclick: () => choose("test") }, "6 m test fix");
  const realButton = el("button", { class: "btn", type: "button", onclick: () => choose("real") }, "Recorded fix");
  const controls = el(
    "div",
    { class: "learn-gate-controls" },
    choice("learn-gate-moment", "Moment", momentButtons),
    choice("learn-gate-source", "GPS fix", [testButton, realButton]),
  );

  // ------------------------------------------------------------- behaviour

  function showMoment(next: Moment): void {
    if (next === moment) return;
    const from = gate;
    moment = next;
    if (mode === "real") fix = moment.realFix;
    morph(from, moment.gate);
    drawFix();
    announce.textContent = summary();
  }

  function choose(next: "test" | "real"): void {
    mode = next;
    fix = next === "test" ? start : moment.realFix;
    drawFix();
    announce.textContent = summary();
  }

  function place(p: Point): void {
    // Keep the mark and its focus ring inside the field.
    const inset = 32 / perMeter;
    const halfX = size.width / (2 * perMeter) - inset;
    const halfY = size.height / (2 * perMeter) - inset;
    mode = "moved";
    fix = { x: clamp(p.x, -halfX, halfX), y: clamp(p.y, -halfY, halfY) };
    drawFix();
  }

  function morph(from: Ellipse, to: Ellipse): void {
    cancelAnimationFrame(frame);
    if (reducedMotion.matches) {
      gate = to;
      drawGate();
      return;
    }
    const began = performance.now();
    const mix = (a: number, b: number, t: number) => a * (b / a) ** t;
    const step = (now: number) => {
      const t = clamp((now - began) / MORPH_MS, 0, 1);
      const ease = 1 - (1 - t) ** 3;
      // Axes span two orders of magnitude, so blend them on a log scale.
      gate =
        t === 1
          ? to
          : {
              major: mix(from.major, to.major, ease),
              minor: mix(from.minor, to.minor, ease),
              angle: from.angle + (to.angle - from.angle) * ease,
            };
      drawGate();
      if (t < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
  }

  const summary = () => {
    const nis = currentNis();
    return `At ${seconds(moment.timeS)}: ${meters(apart(fix, { x: 0, y: 0 }), 1)} from the prediction, NIS ${nisText(nis, moment.limit)}, ${nis > moment.limit ? "rejected" : "accepted"}`;
  };
  // The recorded fix keeps the NIS the C++ filter computed.
  const currentNis = () => (mode === "real" ? moment.nis : nisOf(moment, fix));

  // --------------------------------------------------------------- drawing

  function drawGate(): void {
    const degrees = (-gate.angle * 180) / Math.PI;
    region.setAttribute("rx", String(gate.major * perMeter));
    region.setAttribute("ry", String(gate.minor * perMeter));
    put(region, { x: 0, y: 0 });
    region.setAttribute("transform", `${region.getAttribute("transform")} rotate(${degrees})`);
  }

  function drawFix(): void {
    const nis = currentNis();
    const rejected = nis > moment.limit;
    const distance = apart(fix, { x: 0, y: 0 });
    const at = toScreen(fix);
    const c = toScreen({ x: 0, y: 0 });

    miss.setAttribute("x1", String(c.x));
    miss.setAttribute("y1", String(c.y));
    miss.setAttribute("x2", String(at.x));
    miss.setAttribute("y2", String(at.y));
    missLabel.textContent = meters(distance, 1);

    put(handle, fix);
    handle.classList.toggle("is-rejected", rejected);
    // Around a recorded fix the truth mark takes the place of the arrows.
    handle.classList.toggle("is-real", mode === "real");
    const name = mode === "real" ? "GPS fix" : "Test fix";
    fixLabel.textContent = name;
    handle.setAttribute("aria-label", `${name}. Arrow keys move it, Home puts it back at 6 m`);
    handle.setAttribute("aria-valuenow", distance.toFixed(1));
    handle.setAttribute("aria-valuetext", summary());

    const real = mode === "real";
    truthMark.style.display = truthLabel.style.display = real ? "" : "none";
    put(truthMark, moment.truth);
    // Closer than the marks are wide, truth frames the fix instead of hiding under it.
    const gap = apart(moment.realFix, moment.truth);
    const framed = gap * perMeter < 30;
    truthMark.setAttribute("d", framed ? "M0 -32L32 0L0 32L-32 0Z" : "M0 -9L9 0L0 9L-9 0Z");
    truthMark.classList.toggle("is-frame", framed);
    truthLabel.textContent = framed ? `Truth, ${meters(gap, 1)} from the fix` : "Truth";
    placeLabels(at, real ? toScreen(moment.truth) : null, framed);

    nisValue.textContent = nisText(nis, moment.limit);
    verdict.textContent = rejected ? "Rejected" : "Accepted";
    verdict.classList.toggle("is-rejected", rejected);
    marker.style.left = `${along(nis)}%`;
    momentButtons.forEach((b, i) => b.setAttribute("aria-pressed", String(moments[i] === moment)));
    testButton.setAttribute("aria-pressed", String(mode === "test"));
    realButton.setAttribute("aria-pressed", String(real));
  }

  /**
   * Puts each name beside its mark, in the first spot that is clear of the
   * marks, the dotted line and the names already placed.
   */
  function placeLabels(at: Point, truth: Point | null, framed: boolean): void {
    const c = toScreen({ x: 0, y: 0 });
    const fixHalf = framed && truth ? 34 : truth ? 22 : 31;
    const taken: Box[] = [square(c, 14), square(at, fixHalf)];
    if (truth && !framed) taken.push(square(truth, 13));
    // The scale bar and its label.
    taken.push({ x: 36 + (GRID_M * perMeter) / 2, y: size.height - 18, w: 28 + (GRID_M * perMeter) / 2, h: 12 });
    const reach = Math.hypot(at.x - c.x, at.y - c.y) || 1;
    const line: Box[] = [];
    for (let d = 0; d < reach; d += 6) {
      line.push(square({ x: c.x + ((at.x - c.x) * d) / reach, y: c.y + ((at.y - c.y) * d) / reach }, 2));
    }

    type Spot = Point & { turn?: number };
    /** Returns whether a clear spot was found. Without one the first is used. */
    const settle = (label: SVGElement, spotsFor: (w: number, h: number) => Spot[]): boolean => {
      label.style.display = "";
      const { width, height } = (label as SVGTextElement).getBBox();
      const [w, h] = [width / 2 + 2, height / 2];
      const boxOf = ({ x, y, turn = 0 }: Spot): Box => {
        const [cos, sin] = [Math.abs(Math.cos(turn)), Math.abs(Math.sin(turn))];
        return { x, y, w: w * cos + h * sin, h: w * sin + h * cos };
      };
      const spots = spotsFor(w, h);
      const clear = spots.find((spot) => {
        const box = boxOf(spot);
        const inside = box.x >= box.w && box.x <= size.width - box.w && box.y >= box.h && box.y <= size.height - box.h;
        return inside && ![...taken, ...line].some((other) => overlaps(box, other));
      });
      const spot = clear ?? spots[0]!;
      taken.push(boxOf(spot));
      label.setAttribute("transform", `translate(${spot.x} ${spot.y}) rotate(${((spot.turn ?? 0) * 180) / Math.PI})`);
      return clear !== undefined;
    };
    /** Below, above, left and right of a mark, then its four corners. */
    const around = (p: Point, half: number) => (w: number, h: number): Spot[] => {
      const [dx, dy] = [half + w + 3, half + h + 2];
      const x = clamp(p.x, w + 4, size.width - w - 4);
      return [
        { x, y: p.y + dy },
        { x, y: p.y - dy },
        { x: p.x - dx, y: p.y },
        { x: p.x + dx, y: p.y },
        ...[[-1, 1], [1, -1], [1, 1], [-1, -1]].map(([sx, sy]) => ({ x: p.x + sx! * (w + 6), y: p.y + sy! * dy })),
      ];
    };

    settle(fixLabel, around(at, fixHalf));
    if (truth && framed) settle(truthLabel, around(truth, fixHalf));
    else if (truth) settle(truthLabel, (w, h) => around(truth, 9)(w, h).slice(4));
    // The prediction's name goes on the side away from the fix.
    settle(predictionLabel, (w, h) => {
      const [below, above, left, right] = around(c, 14)(w, h);
      return at.x >= c.x ? [left!, right!, above!, below!] : [right!, left!, above!, below!];
    });
    // Inside the band while it is long, beside the ellipse once it is small.
    const { major, angle } = moment.gate;
    settle(
      regionLabel,
      major * perMeter > size.width / 2
        ? () => [-0.3, 0.3, -0.18, 0.18].map((k) => {
            const d = k * size.width;
            return { x: c.x + d * Math.cos(angle), y: c.y - d * Math.sin(angle), turn: -angle };
          })
        : (w, h) => [...around(c, major * perMeter)(w, h), ...around(at, fixHalf)(w, h)],
    );
    // The distance goes beside the middle of the line, or nowhere.
    const n = { x: (at.y - c.y) / reach, y: -(at.x - c.x) / reach };
    const found = settle(missLabel, (w, h) => {
      const off = Math.abs(n.x) * w + Math.abs(n.y) * h + 3;
      const up = n.y <= 0 ? 1 : -1;
      return [up, -up].map((s) => ({ x: (c.x + at.x) / 2 + s * n.x * off, y: (c.y + at.y) / 2 + s * n.y * off }));
    });
    if (!found) missLabel.style.display = "none";
  }

  function layout(): void {
    const { width, height } = stage.getBoundingClientRect();
    if (width === 0 || height === 0 || (width === size.width && height === size.height)) return;
    size = { width, height };
    perMeter = Math.min(width / FIELD_M.width, height / FIELD_M.height);
    field.setAttribute("viewBox", `0 0 ${width} ${height}`);
    let lines = "";
    const every = GRID_M * perMeter;
    for (let x = (width / 2) % every; x < width; x += every) lines += `M${x} 0V${height}`;
    for (let y = (height / 2) % every; y < height; y += every) lines += `M0 ${y}H${width}`;
    grid.setAttribute("d", lines);
    scaleBar.setAttribute("d", `M14 ${height - 20}v6h${every}v-6`);
    scaleLabel.setAttribute("transform", `translate(${22 + every} ${height - 17})`);
    put(prediction, { x: 0, y: 0 });
    drawGate();
    drawFix();
  }

  // ----------------------------------------------------------------- input

  let grab: Point | null = null;
  const pointAt = (event: MouseEvent): Point => {
    const box = field.getBoundingClientRect();
    return {
      x: (event.clientX - box.left - size.width / 2) / perMeter,
      y: (size.height / 2 - (event.clientY - box.top)) / perMeter,
    };
  };
  const onDown = (event: PointerEvent) => {
    const onHandle = handle.contains(event.target as Node);
    // A finger on empty ground may be scrolling the page; onClick handles taps.
    if (event.button !== 0 || !event.isPrimary || (!onHandle && event.pointerType !== "mouse")) return;
    const p = pointAt(event);
    // Hold the mark where it was picked up, so that it does not jump.
    grab = onHandle ? { x: fix.x - p.x, y: fix.y - p.y } : { x: 0, y: 0 };
    if (!onHandle) place(p);
    field.setPointerCapture(event.pointerId);
    handle.focus({ preventScroll: true });
    event.preventDefault();
  };
  const onTouch = (event: TouchEvent) => {
    if (handle.contains(event.target as Node)) event.preventDefault();
  };
  const onMove = (event: PointerEvent) => {
    if (!grab || !event.isPrimary) return;
    const p = pointAt(event);
    place({ x: p.x + grab.x, y: p.y + grab.y });
  };
  const onUp = () => {
    grab = null;
  };
  const onClick = (event: MouseEvent) => {
    if ((event as PointerEvent).pointerType !== "mouse" && !handle.contains(event.target as Node)) place(pointAt(event));
  };
  const onKey = (event: KeyboardEvent) => {
    const step = event.shiftKey ? 2 : 0.5;
    const move: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, step],
      ArrowDown: [0, -step],
    };
    const by = move[event.key];
    if (event.altKey || event.ctrlKey || event.metaKey || (!by && event.key !== "Home")) return;
    event.preventDefault();
    event.stopPropagation();
    if (by) place({ x: fix.x + by[0], y: fix.y + by[1] });
    else choose("test");
  };
  // These listeners belong to elements that destroy() drops with the figure.
  field.addEventListener("pointerdown", onDown);
  field.addEventListener("pointermove", onMove);
  field.addEventListener("pointerup", onUp);
  field.addEventListener("pointercancel", onUp);
  field.addEventListener("lostpointercapture", onUp);
  field.addEventListener("click", onClick);
  handle.addEventListener("keydown", onKey);
  // Dragging the fix must not scroll the page. A swipe elsewhere still does.
  field.addEventListener("touchstart", onTouch, { passive: false });

  const observer = new ResizeObserver(layout);
  observer.observe(stage);

  return {
    nodes: [
      controls,
      el("div", { class: "learn-gate-figure" }, stage, readout),
      announce,
      el(
        "p",
        { class: "learn-source small" },
        el("span", { class: "tag-live" }, "Live demo"),
        `Gated EKF, a reproduction of M2 seed ${SEED}. This page adds and scores the test fix.`,
      ),
      drawer("Equations", equation(limit)),
    ],
    destroy() {
      cancelAnimationFrame(frame);
      observer.disconnect();
    },
  };
}

function choice(id: string, label: string, buttons: HTMLButtonElement[]): HTMLElement {
  return el(
    "div",
    { class: "learn-gate-choice", role: "group", "aria-labelledby": id },
    el("span", { id, class: "visually-hidden" }, label),
    el("div", { class: "learn-gate-buttons" }, ...buttons),
  );
}

/** The gate equation from docs/model.md, with each symbol in words. */
function equation(limit: number): HTMLElement {
  return el(
    "div",
    { class: "learn-gate-equation" },
    formula("NIS = ", sym("r"), sup("T"), sym("S"), sup("\u22121"), sym("r")),
    symbolList([
      [sym("r"), "GPS fix minus predicted position"],
      [sym("S"), el("span", {}, "how far ", sym("r"), " should spread: filter uncertainty plus GPS noise")],
      [
        el("span", {}, fixed(limit)),
        "passes 99 in 100 good fixes if the model is right (chi-square, 2 degrees of freedom). A design value, not a measured rate.",
      ],
    ]),
  );
}

/** What the gate did with the two fixes it really received, against truth. */
function whatHappened(moments: Moment[]): HTMLElement {
  const origin = { x: 0, y: 0 };
  const row = (label: string, value: (m: Moment) => string) =>
    el(
      "tr",
      {},
      el("th", { scope: "row" }, label),
      ...moments.map((m) => el("td", { class: "num" }, value(m))),
    );
  return el(
    "table",
    { class: "learn-gate-outcome" },
    el("caption", { class: "visually-hidden" }, "The two recorded fixes, compared with the simulator's truth"),
    el(
      "thead",
      {},
      el(
        "tr",
        {},
        el("th", { scope: "col" }, "Recorded fix"),
        ...moments.map((m) => el("th", { scope: "col", class: "num" }, seconds(m.timeS))),
      ),
    ),
    el(
      "tbody",
      {},
      row("Fix error", (m) => meters(apart(m.realFix, m.truth))),
      row("Prediction error", (m) => meters(apart(origin, m.truth))),
      row("NIS", (m) => nisText(m.nis, m.limit)),
      el(
        "tr",
        {},
        el("th", { scope: "row" }, "Gate"),
        ...moments.map((m) =>
          el(
            "td",
            {},
            el(
              "strong",
              { class: `learn-gate-verdict${m.accepted ? "" : " is-rejected"}` },
              m.accepted ? "Accepted" : "Rejected",
            ),
          ),
        ),
      ),
    ),
  );
}
