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
import { formula, sup, sym, symbolList } from "./equation.ts";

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
      { class: "learn-gate-intro" },
      "The gated EKF scores the surprise of each GPS fix: how far it lands from the predicted position, compared " +
        "with how far the filter expected to miss. A fix whose score, called NIS, is above a fixed limit is rejected.",
    ),
    el(
      "p",
      { class: "learn-gate-intro" },
      "The limit is 9.21. If the filter\u2019s model and uncertainty were right, 99 in 100 good fixes would score below " +
        "it (chi-square, 2 degrees of freedom). That is a design value, not a measured rate.",
    ),
    el(
      "p",
      { class: "learn-gate-intro" },
      "Switch moments with the fix 6 m out: this miss passes while the filter is unsure and fails once it is " +
        "confident. Then drag it.",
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
  const regionLabel = svg("text", { class: "learn-gate-region-label", "text-anchor": "middle" }, "Accepted inside");
  const miss = svg("line", { class: "learn-gate-miss" });
  const missLabel = svg("text", { class: "learn-gate-text", "text-anchor": "middle" });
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
      "aria-label": "GPS fix. Arrow keys move it, Home puts it back at 6 m",
      "aria-valuemin": 0,
      "aria-valuemax": Math.ceil(Math.hypot(FIELD_M.width, FIELD_M.height)),
    },
    svg("circle", { class: "learn-gate-hit", r: 26 }),
    svg("circle", { class: "learn-gate-focus", r: 19 }),
    svg("circle", { class: "learn-gate-disc", r: 11 }),
    svg("path", { class: "learn-gate-cross", d: "M-8 -8L8 8M8 -8L-8 8" }),
  );
  const fixLabel = svg("text", { class: "learn-gate-text", "text-anchor": "middle" }, "GPS fix");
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

  /** Who worked out the number below: this page, or the C++ filter. */
  const origin = el("p", { class: "learn-gate-origin small" });
  const live = el("span", { class: "tag-live" }, "Live demo");
  const nisValue = el("output", { class: "learn-gate-nis num" });
  const verdict = el("strong", { class: "learn-gate-verdict" });
  const reason = el("p", { class: "learn-gate-reason" });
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
    origin,
    el("div", { class: "learn-gate-score" }, el("span", { class: "learn-gate-name" }, "NIS"), nisValue, verdict),
    reason,
    gauge,
    equation(),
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
  const realButton = el("button", { class: "btn", type: "button", onclick: () => choose("real") }, "Real fix");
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
    const inset = 22 / perMeter;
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
    // Along the band while it is long, below the ellipse once it is small.
    const long = gate.major * perMeter > size.width / 2;
    const c = toScreen({ x: 0, y: 0 });
    regionLabel.setAttribute(
      "transform",
      long
        ? `translate(${c.x} ${c.y}) rotate(${degrees}) translate(${-size.width * 0.3} 5)`
        : `translate(${c.x} ${c.y + gate.major * perMeter + 20})`,
    );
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
    // Label the miss beside its middle, once there is room for it.
    const reach = Math.hypot(at.x - c.x, at.y - c.y);
    missLabel.style.display = reach < 78 ? "none" : "";
    missLabel.textContent = meters(distance, 1);
    const up = at.x >= c.x ? 1 : -1;
    const side = { x: (up * (at.y - c.y)) / (reach || 1), y: (-up * (at.x - c.x)) / (reach || 1) };
    missLabel.setAttribute(
      "transform",
      `translate(${(c.x + at.x) / 2 + side.x * 24} ${(c.y + at.y) / 2 + side.y * 14 + 5})`,
    );

    // The prediction's name goes on the side away from the fix.
    const left = at.x >= c.x;
    predictionLabel.setAttribute("text-anchor", left ? "end" : "start");
    put(predictionLabel, { x: 0, y: 0 }, left ? -18 : 18, 5);

    put(handle, fix);
    handle.classList.toggle("is-rejected", rejected);
    const below = at.y + 60 < size.height;
    put(fixLabel, fix, 0, below ? (mode === "real" ? 52 : 32) : -22);
    fixLabel.setAttribute("text-anchor", at.x < 50 ? "start" : at.x > size.width - 50 ? "end" : "middle");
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
    truthLabel.setAttribute("text-anchor", framed ? "middle" : "end");
    // Otherwise the name goes across the line from the distance label.
    if (framed) put(truthLabel, moment.truth, 0, -40);
    else put(truthLabel, moment.truth, -side.x * 18, -side.y * 18 + 5);

    nisValue.textContent = nisText(nis, moment.limit);
    verdict.textContent = rejected ? "Rejected" : "Accepted";
    verdict.classList.toggle("is-rejected", rejected);
    if (origin.dataset.real !== String(real)) {
      origin.dataset.real = String(real);
      origin.replaceChildren(real ? live : "Illustration, worked out by this page");
    }
    const [ignore, use] = real ? ["ignored", "used"] : ["would ignore", "would use"];
    reason.textContent = rejected
      ? `Over the limit, so the filter ${ignore} this fix.`
      : `Within the limit, so the filter ${use} this fix.`;
    marker.style.left = `${along(nis)}%`;
    momentButtons.forEach((b, i) => b.setAttribute("aria-pressed", String(moments[i] === moment)));
    testButton.setAttribute("aria-pressed", String(mode === "test"));
    realButton.setAttribute("aria-pressed", String(real));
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
    scaleLabel.setAttribute("transform", `translate(${22 + every} ${height - 12})`);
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
      whatHappened(moments),
      el(
        "p",
        { class: "learn-gate-source small muted" },
        `The gates, the limit and the real fixes come from the C++ filter, just run here on M2 seed ${SEED}, ` +
          "a reproduction of a studied recording. Only the NIS of the test fix, or of a fix you place, is worked out by this page.",
      ),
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
    el("span", { id, class: "learn-gate-choice-label" }, label),
    el("div", { class: "learn-gate-buttons" }, ...buttons),
  );
}

/** The gate equation from docs/model.md, with each symbol in words. */
function equation(): HTMLElement {
  return el(
    "div",
    { class: "learn-gate-equation" },
    formula("NIS = ", sym("r"), sup("T"), sym("S"), sup("\u22121"), sym("r")),
    symbolList([
      [sym("r"), "GPS fix minus predicted position"],
      [sym("S"), el("span", {}, "how far ", sym("r"), " should spread: filter uncertainty plus GPS noise")],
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
    "div",
    { class: "learn-gate-outcome" },
    el(
      "p",
      { class: "learn-gate-punchline" },
      "Here the gate accepted the bad fix and rejected the good one. It cannot tell a bad fix from a bad estimate.",
    ),
    el(
      "table",
      {},
      el(
        "caption",
        { class: "learn-gate-caption" },
        el("span", { class: "tag-live" }, "Live demo"),
        " The two real fixes, compared with the simulator's truth",
      ),
      el(
        "thead",
        {},
        el(
          "tr",
          {},
          el("th", { scope: "col" }, "Real fix at"),
          ...moments.map((m) => el("th", { scope: "col", class: "num" }, seconds(m.timeS))),
        ),
      ),
      el(
        "tbody",
        {},
        row("GPS fix error", (m) => meters(apart(m.realFix, m.truth))),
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
    ),
  );
}
