import "../styles/learn-update.css";
import type { App, Mounted } from "../core/app.ts";
import { DEFAULT_SPEC } from "../core/config.ts";
import type { RunResult } from "../core/contract.ts";
import { GPS_STATUS, SENSOR, STATE_SIZE } from "../core/contract.ts";
import type { Ellipse } from "../core/ellipse.ts";
import { covarianceEllipse } from "../core/ellipse.ts";
import { el, svg } from "../ui/dom.ts";
import { fixed, meters } from "../ui/format.ts";
import { ignoreScrollTouch } from "../ui/touch-range.ts";
import { formula, sup, sym, symbolList } from "./equation.ts";

/** Interactive explainer: a GPS fix pulls the estimate part of the way. */
export function mountUpdate(root: HTMLElement, app: App): Mounted {
  const pull = createPull();
  const real = createRealUpdate();
  const source = el("p", { class: "small muted" });

  const article = el(
    "article",
    { class: "learn-update", "aria-labelledby": "learn-update-title" },
    el("h2", { id: "learn-update-title" }, "A GPS fix pulls the estimate part of the way"),
    el(
      "p",
      {},
      "The filter does not jump to a new fix. It covers a fraction of the distance, called the Kalman gain. " +
        "The less certain the prediction is compared with the fix, the larger the gain.",
    ),
    el("div", { class: "learn-update-figure" }, pull.node, real.node),
    el(
      "p",
      {},
      "The real filter does this in six dimensions, so a position fix can also correct heading, speed, turn rate and " +
        "gyro bias. It updates the covariance with the Joseph form, which holds up better against rounding error.",
    ),
    equation(),
    el(
      "p",
      {},
      "The code never forms the inverse of ", sym("S"), ". It solves for the gain with a Cholesky factorization instead. " +
        "After the correction it wraps yaw back into one full turn.",
    ),
    source,
  );
  root.append(article);

  const resize = new ResizeObserver(() => {
    pull.resize();
    real.resize();
  });
  resize.observe(pull.plot);
  resize.observe(real.plot);

  const unwatchResult = app.store.watch((s) => s.result, (result) => {
    real.show(result);
    source.textContent =
      "Source: the bells are an Illustration computed by this page. " +
      (result
        ? `The real update is from the current Live demo run of the C++ filter, seed ${result.recording.spec.seed}.`
        : "The real update appears when the C++ filter has run.");
  });
  const unwatchPhase = app.store.watch((s) => s.phase, (phase) => real.setFailed(phase === "error"));

  return {
    destroy() {
      unwatchResult();
      unwatchPhase();
      resize.disconnect();
      pull.destroy();
      article.remove();
    },
  };
}

/** The update equations from docs/model.md, with P′ for the new covariance. */
function equation(): HTMLElement {
  const t = () => sup("T");
  const factor = () => ["(", sym("I"), " \u2212 ", sym("KH"), ")"];
  return el(
    "div",
    { class: "learn-update-equation" },
    el(
      "div",
      { class: "learn-update-math" },
      formula(sym("r"), " = ", sym("z"), " \u2212 ", sym("Hs")),
      formula(sym("S"), " = ", sym("HPH"), t(), " + ", sym("R")),
      formula(sym("K"), " = ", sym("PH"), t(), " ", sym("S"), sup("\u22121")),
      formula(sym("s\u2032"), " = ", sym("s"), " + ", sym("Kr")),
      formula(sym("P\u2032"), " = ", ...factor(), sym("P"), ...factor(), t(), " + ", sym("KRK"), t()),
    ),
    symbolList([
      [el("span", {}, sym("s"), ", ", sym("s\u2032")), "state before and after"],
      [sym("z"), "GPS fix"],
      [sym("H"), "picks position out of the state"],
      [sym("r"), "fix minus predicted position"],
      [sym("R"), "covariance of the fix"],
      [sym("S"), el("span", {}, "covariance of ", sym("r"))],
      [el("span", {}, sym("P"), ", ", sym("P\u2032")), "state covariance before and after"],
      [sym("K"), "Kalman gain: how much of the miss goes into each part of the state"],
      [sym("I"), "identity matrix"],
    ]),
  );
}

function legendRow(kind: "before" | "fix" | "after", name: string, ...values: Node[]): HTMLElement {
  const shape =
    kind === "fix"
      ? svg("path", { d: "M10 3 L15 8 L10 13 L5 8 Z" })
      : svg("ellipse", { cx: 10, cy: 8, rx: 8, ry: 5 });
  const swatch = svg("svg", { class: `learn-update-swatch is-${kind}`, viewBox: "0 0 20 16", width: 20, height: 16, "aria-hidden": "true" }, shape);
  return el("tr", {}, el("th", { scope: "row" }, swatch as unknown as Node, name), ...values);
}

function valueTable(caption: string, columns: string[], rows: HTMLElement[]): HTMLElement {
  return el(
    "table",
    { class: "learn-update-table" },
    el("caption", { class: "visually-hidden" }, caption),
    el("thead", {}, el("tr", {}, el("td", {}), ...columns.map((name) => el("th", { scope: "col" }, name)))),
    el("tbody", {}, ...rows),
  );
}

// ------------------------------------------------- one-dimensional picture

/** Visible stretch of road, with the prediction at 0 m. */
const SPAN_M = 3;
const FIX_LIMIT_M = 2.4;
const FIX_STEP_M = 0.1;
const SIGMA = { min: 0.3, max: 1.5, step: 0.05, start: 0.5 };
/** The simulator's default GPS noise, one standard deviation. */
const FIX_SIGMA_M = DEFAULT_SPEC.gpsNoiseStdM;

const density = (x: number, mean: number, sigma: number) =>
  Math.exp(-0.5 * ((x - mean) / sigma) ** 2) / (sigma * Math.sqrt(2 * Math.PI));

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** Scalar update with H = 1: gain P / (P + R), variance (1 - K) P. */
function combine(sigma: number, fix: number) {
  const gain = sigma ** 2 / (sigma ** 2 + FIX_SIGMA_M ** 2);
  return { gain, mean: gain * fix, sigma: sigma * Math.sqrt(1 - gain) };
}

const TALLEST = density(0, 0, combine(SIGMA.min, 0).sigma);

function createPull() {
  let fix = 1.6;
  let sigma = SIGMA.start;
  let width = 0;
  let dragOffset: number | null = null;

  const HEIGHT = 306;
  const AXIS_Y = 216;
  const LANE_Y = 262;
  const TOP = 14;

  const beforeBell = svg("path", { class: "learn-update-bell is-before" });
  const fixBell = svg("path", { class: "learn-update-bell is-fix" });
  const afterBell = svg("path", { class: "learn-update-bell is-after" });
  const axis = svg("g", { class: "learn-update-axis" });
  const gap = svg("line", { class: "learn-update-gap", y1: LANE_Y, y2: LANE_Y });
  const move = svg("line", { class: "learn-update-move", y1: LANE_Y, y2: LANE_Y });
  const start = svg("circle", { class: "learn-update-start", cy: LANE_Y, r: 6 });
  const end = svg("circle", { class: "learn-update-end", cy: LANE_Y, r: 7 });
  const stems = svg("path", { class: "learn-update-stems" });
  const share = svg("text", { class: "learn-update-share", y: LANE_Y + 36, "text-anchor": "middle" });
  const handle = svg(
    "g",
    { class: "learn-update-handle", role: "slider", tabindex: 0, "aria-label": "Position of the GPS fix", "aria-valuemin": -FIX_LIMIT_M, "aria-valuemax": FIX_LIMIT_M },
    svg("circle", { class: "learn-update-hit", r: 24 }),
    svg("circle", { class: "learn-update-ring", r: 19 }),
    svg("circle", { class: "learn-update-knob", r: 14 }),
    svg("path", { class: "learn-update-grip", d: "M-4 -4 L-8 0 L-4 4 M4 -4 L8 0 L4 4" }),
  );
  const drawing = svg("svg", { height: HEIGHT, role: "group", "aria-label": "Predicted, measured and combined position along one line" },
    beforeBell, fixBell, afterBell, stems, axis, gap, move, start, share, handle, end);
  const plot = el("div", { class: "learn-update-plot" }, drawing);

  const cell = () => el("td", { class: "num" });
  const cells = { sigma: cell(), fix: cell(), after: cell(), afterSigma: cell() };
  const table = valueTable("The one-dimensional update", ["Position", "Std dev"], [
    legendRow("before", "Prediction", el("td", { class: "num" }, meters(0)), cells.sigma),
    legendRow("fix", "GPS fix", cells.fix, el("td", { class: "num" }, meters(FIX_SIGMA_M))),
    legendRow("after", "Estimate", cells.after, cells.afterSigma),
  ]);

  const slider = el("input", {
    id: "learn-update-sigma", type: "range", min: SIGMA.min, max: SIGMA.max, step: SIGMA.step, value: SIGMA.start,
  });
  ignoreScrollTouch(slider);
  slider.addEventListener("input", () => {
    sigma = Number(slider.value);
    draw();
  });
  const sigmaText = el("output", { class: "num", for: "learn-update-sigma" });
  const gainText = el("output", { class: "num learn-update-gain", for: "learn-update-sigma" });

  const toX = (m: number) => ((m + SPAN_M) / (2 * SPAN_M)) * width;
  const toM = (x: number) => (x / width) * 2 * SPAN_M - SPAN_M;

  const bell = (mean: number, s: number, closed: boolean) => {
    // Stop at 4 standard deviations, where the curve meets the axis.
    const from = Math.max(-SPAN_M, mean - 4 * s);
    const to = Math.min(SPAN_M, mean + 4 * s);
    const points: string[] = [];
    for (let i = 0; i <= 240; i++) {
      const m = from + (i / 240) * (to - from);
      const y = AXIS_Y - (density(m, mean, s) / TALLEST) * (AXIS_Y - TOP);
      points.push(`${toX(m).toFixed(1)} ${y.toFixed(1)}`);
    }
    return `M${points.join("L")}${closed ? `V${AXIS_Y}H${toX(from).toFixed(1)}Z` : ""}`;
  };
  const peakY = (s: number) => AXIS_Y - (density(0, 0, s) / TALLEST) * (AXIS_Y - TOP);

  const draw = () => {
    const after = combine(sigma, fix);
    const percent = `${Math.round(after.gain * 100)}%`;
    sigmaText.textContent = meters(sigma);
    cells.sigma.textContent = meters(sigma);
    cells.fix.textContent = meters(fix);
    cells.after.textContent = meters(after.mean);
    cells.afterSigma.textContent = meters(after.sigma);
    gainText.textContent = fixed(after.gain);
    slider.setAttribute("aria-valuetext", `${meters(sigma)}, gain ${fixed(after.gain)}`);
    handle.setAttribute("aria-valuenow", fixed(fix, 1));
    handle.setAttribute("aria-valuetext", `${meters(fix, 1)} from the prediction, estimate moves to ${meters(after.mean)}`);
    if (width <= 0) return;

    const [x0, x1, xf] = [toX(0), toX(after.mean), toX(fix)];
    beforeBell.setAttribute("d", bell(0, sigma, false));
    fixBell.setAttribute("d", bell(fix, FIX_SIGMA_M, false));
    afterBell.setAttribute("d", bell(after.mean, after.sigma, true));
    stems.setAttribute("d", `M${x0} ${peakY(sigma)}V${LANE_Y}M${x1} ${peakY(after.sigma)}V${LANE_Y}M${xf} ${peakY(FIX_SIGMA_M)}V${LANE_Y}`);
    gap.setAttribute("x1", String(x0));
    gap.setAttribute("x2", String(xf));
    move.setAttribute("x1", String(x0));
    move.setAttribute("x2", String(x1));
    start.setAttribute("cx", String(x0));
    end.setAttribute("cx", String(x1));
    handle.setAttribute("transform", `translate(${xf} ${LANE_Y})`);
    share.textContent = Math.abs(fix) < FIX_STEP_M / 2 ? "No gap to close" : `Moves ${percent} of the way`;
    share.setAttribute("x", String(clamp((x0 + xf) / 2, 84, width - 84)));
  };

  const drawAxis = () => {
    axis.replaceChildren(svg("line", { x1: 0, x2: width, y1: AXIS_Y, y2: AXIS_Y }));
    for (let m = 1 - SPAN_M; m < SPAN_M; m++) {
      const x = toX(m);
      axis.append(
        svg("line", { x1: x, x2: x, y1: AXIS_Y, y2: AXIS_Y + 5 }),
        svg("text", { x: x + 5, y: AXIS_Y + 17 }, `${m} m`),
      );
    }
  };

  const setFix = (m: number) => {
    const next = clamp(Math.round(m / FIX_STEP_M) * FIX_STEP_M, -FIX_LIMIT_M, FIX_LIMIT_M);
    if (Math.abs(next - fix) < 1e-9) return;
    // Adding 0 turns a rounded -0 into 0.
    fix = next + 0;
    draw();
  };

  const localX = (event: PointerEvent) => event.clientX - drawing.getBoundingClientRect().left;
  handle.addEventListener("pointerdown", (event) => {
    const e = event as PointerEvent;
    if (e.button !== 0) return;
    dragOffset = localX(e) - toX(fix);
    handle.setPointerCapture(e.pointerId);
  });
  handle.addEventListener("pointermove", (event) => {
    if (dragOffset !== null) setFix(toM(localX(event as PointerEvent) - dragOffset));
  });
  const release = () => {
    dragOffset = null;
  };
  handle.addEventListener("pointerup", release);
  handle.addEventListener("pointercancel", release);
  handle.addEventListener("keydown", (event) => {
    const e = event as KeyboardEvent;
    const steps: Record<string, number> = {
      ArrowRight: fix + FIX_STEP_M, ArrowUp: fix + FIX_STEP_M,
      ArrowLeft: fix - FIX_STEP_M, ArrowDown: fix - FIX_STEP_M,
      PageUp: fix + 0.5, PageDown: fix - 0.5, Home: -FIX_LIMIT_M, End: FIX_LIMIT_M,
    };
    const target = steps[e.key];
    if (target === undefined || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    // The page also listens for arrow keys to move the playhead.
    e.stopPropagation();
    setFix(target);
  });

  const node = el(
    "section",
    { class: "learn-update-pull", "aria-labelledby": "learn-update-pull-title" },
    el("div", { class: "learn-update-head" }, el("h3", { id: "learn-update-pull-title" }, "In one dimension"), el("span", { class: "small muted" }, "Illustration. Drag the yellow handle.")),
    plot,
    el(
      "div",
      { class: "learn-update-controls" },
      el("div", { class: "field" }, el("div", { class: "learn-update-label" }, el("label", { for: "learn-update-sigma" }, "Prediction uncertainty"), sigmaText), slider),
      el("div", { class: "learn-update-gainbox" }, el("span", {}, "Gain"), gainText),
    ),
    table,
  );

  draw();
  return {
    node,
    plot,
    resize() {
      const next = plot.clientWidth;
      if (next === width || next <= 0) return;
      width = next;
      drawing.setAttribute("width", String(width));
      drawAxis();
      draw();
    },
    destroy: release,
  };
}

// ------------------------------------------------------- one real GPS update

interface RealUpdate {
  tUs: number;
  before: { x: number; y: number; sx: number; sy: number; ellipse: Ellipse };
  fix: { x: number; y: number; sx: number; sy: number; ellipse: Ellipse };
  after: { x: number; y: number; sx: number; sy: number; ellipse: Ellipse };
  gapM: number;
  movedM: number;
}

/**
 * The accepted fix that moved the basic EKF furthest, leaving out fixes the
 * simulator had offset. Every value is read from the C++ replay or its input.
 */
function pickUpdate(result: RunResult): RealUpdate | null {
  const { gps } = result.methods.ekf.run;
  const clean = new Set(result.recording.fixes.filter((f) => f.kind === "clean").map((f) => f.tUs));
  let best = -1;
  let furthest = -1;
  for (let i = 0; i < gps.count; i++) {
    if (gps.status[i] !== GPS_STATUS.ACCEPTED || !clean.has(gps.tUs[i]!)) continue;
    const o = i * STATE_SIZE;
    const moved = Math.hypot(gps.post[o]! - gps.pre[o]!, gps.post[o + 1]! - gps.pre[o + 1]!);
    if (moved > furthest) [furthest, best] = [moved, i];
  }
  if (best < 0) return null;

  const { sensors } = result.recording;
  let row = -1;
  for (let i = 0; i < sensors.count && row < 0; i++) {
    if (sensors.kind[i] === SENSOR.GPS && sensors.tUs[i] === gps.tUs[best]) row = i;
  }
  if (row < 0) return null;

  const point = (x: number, y: number, xx: number, xy: number, yy: number) => ({
    x, y, sx: Math.sqrt(xx), sy: Math.sqrt(yy), ellipse: covarianceEllipse(xx, xy, yy),
  });
  const o = best * STATE_SIZE;
  const c = best * STATE_SIZE * STATE_SIZE;
  const estimate = (state: Float64Array, cov: Float64Array) =>
    point(state[o]!, state[o + 1]!, cov[c]!, cov[c + 1]!, cov[c + STATE_SIZE + 1]!);
  return {
    tUs: gps.tUs[best]!,
    before: estimate(gps.pre, gps.preCov),
    fix: point(gps.zx[best]!, gps.zy[best]!, sensors.r11[row]!, sensors.r12[row]!, sensors.r22[row]!),
    after: estimate(gps.post, gps.postCov),
    gapM: Math.hypot(gps.rx[best]!, gps.ry[best]!),
    movedM: furthest,
  };
}

function createRealUpdate() {
  let result: RunResult | null = null;
  let update: RealUpdate | null = null;
  let failed = false;
  let width = 0;
  const HEIGHT = 306;

  const drawing = svg("svg", { height: HEIGHT, role: "img" });
  const plot = el("div", { class: "learn-update-plot learn-update-tarmac" }, drawing);
  const empty = el("p", { class: "learn-update-empty" });
  plot.append(empty);
  const summary = el("p", { class: "learn-update-summary" });
  const makeCells = () => [0, 1, 2, 3].map(() => el("td", { class: "num" }));
  const rows = { before: makeCells(), fix: makeCells(), after: makeCells() };
  const table = valueTable("One real GPS update, in meters", ["x", "y", "Std x", "Std y"], [
    legendRow("before", "Before", ...rows.before),
    legendRow("fix", "GPS fix", ...rows.fix),
    legendRow("after", "After", ...rows.after),
  ]);

  const tag = el("span", { class: "tag-live" }, "Live demo");
  const note = el("p", { class: "small muted" }, "All values in meters. Outlines are nominal 95% ellipses. When an ellipse is slanted, the estimate can move off the dotted line.");

  const node = el(
    "section",
    { class: "learn-update-real", "aria-labelledby": "learn-update-real-title" },
    el("div", { class: "learn-update-head" }, el("h3", { id: "learn-update-real-title" }, "One real update"), tag),
    plot,
    summary,
    table,
    note,
  );

  const draw = () => {
    empty.hidden = update !== null;
    for (const part of [tag, summary, table, note]) part.hidden = update === null;
    empty.textContent = failed
      ? "The C++ filter did not finish, so there is no update to show."
      : result ? "This run has no clean GPS fix to show." : "Waiting for the C++ filter.";
    drawing.replaceChildren();
    if (!update || width <= 0) return;
    const { before, fix, after } = update;

    // Fit all three ellipses, with room for the labels.
    const reach = (p: RealUpdate["fix"]) => {
      const { major, minor, angle } = p.ellipse;
      return {
        x: Math.hypot(major * Math.cos(angle), minor * Math.sin(angle)),
        y: Math.hypot(major * Math.sin(angle), minor * Math.cos(angle)),
      };
    };
    const all = [before, fix, after];
    const west = Math.min(...all.map((p) => p.x - reach(p).x));
    const east = Math.max(...all.map((p) => p.x + reach(p).x));
    const south = Math.min(...all.map((p) => p.y - reach(p).y));
    const north = Math.max(...all.map((p) => p.y + reach(p).y));
    const [padX, padTop, padBottom] = [24, 24, 48];
    const scale = Math.min((width - 2 * padX) / (east - west), (HEIGHT - padTop - padBottom) / (north - south));
    const midY = (padTop + HEIGHT - padBottom) / 2;
    const at = (p: { x: number; y: number }): [number, number] => [
      width / 2 + (p.x - (west + east) / 2) * scale,
      midY - (p.y - (south + north) / 2) * scale,
    ];
    const outline = (p: RealUpdate["fix"], kind: string) => {
      const [x, y] = at(p);
      const { major, minor, angle } = p.ellipse;
      const turn = (-angle * 180) / Math.PI;
      return svg("ellipse", { class: `learn-update-outline is-${kind}`, rx: major * scale, ry: minor * scale, transform: `translate(${x} ${y}) rotate(${turn})` });
    };

    const [bx, by] = at(before);
    const [fx, fy] = at(fix);
    const [ax, ay] = at(after);
    const length = Math.hypot(fx - bx, fy - by) || 1;
    const [ux, uy] = [(fx - bx) / length, (fy - by) / length];
    const label = (text: string, x: number, y: number, dx: number, dy: number) =>
      svg("text", {
        class: "learn-update-name",
        x: x + dx * 22,
        y: y + dy * 18 + 5,
        "text-anchor": Math.abs(dx) < 0.4 ? "middle" : dx > 0 ? "start" : "end",
      }, text);

    const bar = [50, 20, 10, 5, 2, 1, 0.5, 0.2].find((m) => m * scale <= width / 3) ?? 0.1;
    const barY = HEIGHT - 18;
    // "Before" and "After" sit on opposite sides of the line, clear of each other.
    const side = ux > 0 ? 1 : -1;
    drawing.append(
      outline(fix, "fix"),
      outline(before, "before"),
      outline(after, "after"),
      svg("line", { class: "learn-update-gap", x1: bx, y1: by, x2: fx, y2: fy }),
      svg("line", { class: "learn-update-move", x1: bx, y1: by, x2: ax, y2: ay }),
      svg("circle", { class: "learn-update-start", cx: bx, cy: by, r: 6 }),
      svg("path", { class: "learn-update-fixmark", d: `M${fx} ${fy - 9}l9 9l-9 9l-9 -9Z` }),
      svg("circle", { class: "learn-update-end", cx: ax, cy: ay, r: 7 }),
      label("Before", bx, by, -uy * side, ux * side),
      label("GPS fix", fx, fy, ux, uy),
      label("After", ax, ay, uy * side, -ux * side),
      svg("path", { class: "learn-update-scale", d: `M16 ${barY - 5}v5h${bar * scale}v-5` }),
      svg("text", { class: "learn-update-scaletext", x: 24 + bar * scale, y: barY + 2 }, `${bar} m`),
    );
    drawing.setAttribute("aria-label", `Top view of one GPS update. The fix is ${meters(update.gapM)} from the prediction and the estimate moves ${meters(update.movedM)}.`);
  };

  return {
    node,
    plot,
    show(next: RunResult | null) {
      result = next;
      update = result ? pickUpdate(result) : null;
      for (const kind of ["before", "fix", "after"] as const) {
        const p = update?.[kind];
        [p?.x, p?.y, p?.sx, p?.sy].forEach((value, i) => (rows[kind][i]!.textContent = fixed(value)));
      }
      summary.textContent = update
        ? `The clean fix that moved the basic EKF furthest in this run, at ${(update.tUs / 1e6).toFixed(1)} s. ` +
          `It was ${meters(update.gapM)} from the prediction, and the estimate moved ${meters(update.movedM)}.`
        : "";
      draw();
    },
    setFailed(value: boolean) {
      failed = value;
      if (!update) draw();
    },
    resize() {
      const next = plot.clientWidth;
      if (next === width || next <= 0) return;
      width = next;
      drawing.setAttribute("width", String(width));
      draw();
    },
  };
}
