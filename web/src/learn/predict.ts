import "../styles/learn-predict.css";
import type { App, Mounted } from "../core/app.ts";
import type { Engine, RawReplay, SensorLog } from "../core/contract.ts";
import { SENSOR, STATE, STATE_SIZE } from "../core/contract.ts";
import { DEFAULT_SPEC, FILTER_CONF } from "../core/config.ts";
import type { Ellipse } from "../core/ellipse.ts";
import { covarianceEllipse } from "../core/ellipse.ts";
import { el, svg } from "../ui/dom.ts";
import { degrees, meters, seconds } from "../ui/format.ts";
import { ignoreScrollTouch } from "../ui/touch-range.ts";
import { dragSideways } from "./drag.ts";
import { formula, sup, sym, symbolList } from "./equation.ts";

/*
 * A handmade drive for the real C++ filter: straight with GPS so it settles,
 * then gyro and wheel readings only. The readings carry no random noise, but
 * they report the same variances as the simulator, which is what the
 * covariance responds to.
 */
const SPEED_MPS = 1.5;
const TURN_RADPS = 0.1;
const GPS_S = 10;
const BLIND_S = 20;
const GYRO_HZ = 100;
const WHEEL_EVERY = 5;
const GPS_EVERY = 20;

const START_S = 12;
const PLAY_S = 6;
const GHOST_EVERY_S = 2.5;
/** How far off the outlined robots' heading is, in standard deviations. */
const HEADING_SDS = 2;

/** Room a heading label needs beside its robot, in pixels. */
const LABEL_PX = 134;

/** Ground shown on the stage, in meters. */
const VIEW = { left: -3.6, right: 31.4, up: 12.6, down: 12.6 };
const DEG = 180 / Math.PI;

type Motion = "straight" | "turning";
const RATE: Record<Motion, number> = { straight: 0, turning: TURN_RADPS };

interface Pose {
  x: number;
  y: number;
  yaw: number;
}

/** The filter's answer at one moment, positions relative to the last fix. */
interface Sample extends Pose {
  ellipse: Ellipse;
  yawSd: number;
  /** Likely position error that goes with a heading error of one std. */
  swing: { x: number; y: number };
}

function handmadeLog(rate: number): SensorLog {
  const rows: number[][] = [];
  const gyroVar = DEFAULT_SPEC.gyroNoiseStdRadps ** 2;
  const wheelVar = DEFAULT_SPEC.wheelNoiseStdMps ** 2;
  const gpsVar = DEFAULT_SPEC.gpsNoiseStdM ** 2;
  const lastFix = GPS_S * GYRO_HZ;
  for (let k = 0; k <= lastFix + BLIND_S * GYRO_HZ; k++) {
    const tUs = (k * 1e6) / GYRO_HZ;
    rows.push([tUs, SENSOR.GYRO, k < lastFix ? 0 : rate, 0, gyroVar, 0]);
    if (k % WHEEL_EVERY === 0) rows.push([tUs, SENSOR.WHEEL, SPEED_MPS, 0, wheelVar, 0]);
    // Every fix falls on the straight stretch, so it lies on the x axis.
    if (k % GPS_EVERY === 0 && k <= lastFix) {
      rows.push([tUs, SENSOR.GPS, (SPEED_MPS * k) / GYRO_HZ, 0, gpsVar, gpsVar]);
    }
  }
  const column = (i: number) => Float64Array.from(rows, (row) => row[i]!);
  return {
    count: rows.length,
    tUs: column(0),
    kind: Uint8Array.from(rows, (row) => row[1]!),
    z1: column(2),
    z2: column(3),
    r11: column(4),
    r12: new Float64Array(rows.length),
    r22: column(5),
  };
}

function readSample(raw: RawReplay, row: number): Sample {
  const s = row * STATE_SIZE;
  const cov = (i: number, j: number) => raw.cov![(s + i) * STATE_SIZE + j]!;
  const { PX, PY, YAW } = STATE;
  const yawSd = Math.sqrt(cov(YAW, YAW));
  return {
    x: raw.state[s + PX]! - SPEED_MPS * GPS_S,
    y: raw.state[s + PY]!,
    yaw: raw.state[s + YAW]!,
    ellipse: covarianceEllipse(cov(PX, PX), cov(PX, PY), cov(PY, PY)),
    yawSd,
    swing: { x: cov(PX, YAW) / yawSd, y: cov(PY, YAW) / yawSd },
  };
}

/** One sample per gyro step from the last fix on, after same-time events. */
function drive(engine: Engine, rate: number): Sample[] {
  const raw = engine.replay("ekf", handmadeLog(rate), FILTER_CONF);
  const samples: Sample[] = [];
  for (let i = 0; i < raw.count; i++) {
    if (raw.tUs[i]! >= GPS_S * 1e6 && raw.tUs[i + 1] !== raw.tUs[i]) samples.push(readSample(raw, i));
  }
  return samples;
}

/** The estimate is always the basic EKF. Without GPS the gate has no part. */
export function mountPredict(root: HTMLElement, app: App): Mounted {
  root.dataset.explainer = "predict";

  let drives: Record<Motion, Sample[]> | null = null;
  let motion: Motion = "straight";
  let timeS = START_S;
  let frame = 0;
  let width = 0;

  // ------------------------------------------------------------- page parts
  const stage = svg("svg", { class: "lpredict-stage", role: "img" });
  const status = el("p", { class: "lpredict-status", role: "status" }, "Running the C++ filter\u2026");
  const slider = el("input", {
    type: "range",
    id: "lpredict-time",
    min: 0,
    max: BLIND_S,
    step: 0.1,
    value: START_S,
    disabled: true,
  });
  const clock = el("output", { class: "lpredict-clock", for: "lpredict-time" }, seconds(START_S));
  const play = el("button", { class: "btn btn-primary lpredict-play", type: "button", disabled: true }, "Play");
  const motions = (["straight", "turning"] as const).map((id) =>
    el(
      "button",
      { class: "btn", type: "button", "aria-pressed": String(id === motion), onclick: () => choose(id) },
      id === "straight" ? "Straight" : "Turning",
    ),
  );
  const readout = (name: string) => {
    const value = el("dd", { class: "num" }, "n/a");
    return { value, row: el("div", {}, el("dt", {}, name), value) };
  };
  const halfLength = readout("Ellipse half-length");
  const halfWidth = readout("Ellipse half-width");
  const heading = readout("Heading, 1 standard deviation");

  const key = (shape: SVGElement, words: string) =>
    el("li", {}, svg("svg", { viewBox: "0 0 28 16", width: 28, height: 16, "aria-hidden": "true" }, shape), words);

  const layout = el(
    "div",
    { class: "lpredict-layout" },
    el(
      "div",
      { class: "lpredict-text" },
      el("h2", { id: "lpredict-title" }, "Without GPS, uncertainty grows sideways"),
      el(
        "p",
        {},
        "Between GPS fixes the filter predicts: it moves its estimate along using speed and turn rate. Each prediction adds uncertainty to its covariance, the running record of how unsure it is. Wheel and gyro readings keep speed and turning in check, but without GPS the uncertainty in position keeps growing. Drawn on the ground, it is an ellipse.",
      ),
      el(
        "p",
        {},
        "A heading error swings the whole path since the last fix, so a small angle becomes a large sideways miss farther on. The ellipse stretches across the line back to that fix. Distance stays well known, because the wheel measures speed.",
      ),
      el(
        "div",
        { class: "lpredict-equation" },
        formula(sym("p", "x"), "\u2032 = ", sym("p", "x"), " + ", sym("h"), " ", sym("v"), " cos(", sym("yaw"), ")"),
        formula(sym("p", "y"), "\u2032 = ", sym("p", "y"), " + ", sym("h"), " ", sym("v"), " sin(", sym("yaw"), ")"),
        el(
          "p",
          {},
          "Because of the sine and cosine, the filter treats each step as a straight-line approximation around its current estimate. That is the extended part, and it gets worse when the heading is far off. ",
          sym("F"),
          " is that approximation (the Jacobian).",
        ),
        formula(sym("P\u2032"), " = ", sym("FPF"), sup("T"), " + ", sym("Q", "h")),
        symbolList([
          [el("span", {}, sym("p", "x"), ", ", sym("p", "y")), "position"],
          [el("span", {}, sym("v"), ", ", sym("yaw")), "speed and heading"],
          [el("span", {}, sym("P"), ", ", sym("P\u2032")), "covariance before and after one step"],
          [sym("F"), "how the step carries old errors forward, heading into position included"],
          [sym("Q", "h"), el("span", {}, "new doubt about speed, turn rate and gyro bias over one step")],
          [sym("h"), "length of the step in seconds"],
        ]),
      ),
    ),
    el(
      "figure",
      { class: "lpredict-figure" },
      el(
        "div",
        { class: "lpredict-controls" },
        el("div", { class: "lpredict-motions", role: "group", "aria-label": "Motion after the last fix" }, ...motions),
        play,
        el(
          "div",
          { class: "lpredict-time" },
          el("div", { class: "lpredict-time-head" }, el("label", { for: "lpredict-time" }, "Time since the last GPS fix"), clock),
          slider,
          el("div", { class: "lpredict-ticks", "aria-hidden": "true" }, ...[0, 5, 10, 15, 20].map((t) => el("span", {}, `${t}`))),
        ),
      ),
      el("div", { class: "lpredict-frame" }, stage, status),
      el("dl", { class: "lpredict-readouts" }, halfLength.row, halfWidth.row, heading.row),
      el(
        "ul",
        { class: "lpredict-key" },
        key(svg("ellipse", { class: "lpredict-now", cx: 14, cy: 8, rx: 12, ry: 6 }), "95% ellipse now"),
        key(svg("ellipse", { class: "lpredict-earlier", cx: 14, cy: 8, rx: 12, ry: 6 }), `Every ${GHOST_EVERY_S} s before`),
        key(
          svg("rect", { class: "lpredict-swung", x: 5, y: 3, width: 18, height: 10, rx: 2 }),
          `Likely spot if the heading is off by ${HEADING_SDS} standard deviations`,
        ),
      ),
      el(
        "figcaption",
        { class: "small muted" },
        el("span", { class: "tag-live" }, "Live demo"),
        ` Covariance from the basic EKF, the C++ filter running in this browser. This page feeds it noise-free readings at ${SPEED_MPS} m/s: ${GPS_S} s straight with GPS, then none, turning at 0 or ${TURN_RADPS} rad/s. Ellipse sizes run from the center to the edge, so they compare directly with a position error. The 95% is the filter\u2019s own claim, not measured coverage.`,
      ),
    ),
  );
  const article = el("article", { class: "lpredict", "aria-labelledby": "lpredict-title" }, layout);
  root.append(article);

  // --------------------------------------------------------------- geometry
  let scale = 1;
  let height = 0;
  let margin = 0;
  /** Turns the drawing so both drives run left to right. World is unchanged. */
  let tilt = 0;
  const project = (x: number, y: number): [number, number] => [
    margin + (x * Math.cos(tilt) - y * Math.sin(tilt) - VIEW.left) * scale,
    (VIEW.up - x * Math.sin(tilt) - y * Math.cos(tilt)) * scale,
  ];
  const line = (points: readonly Pose[]) =>
    points.map((p, i) => `${i ? "L" : "M"}${project(p.x, p.y).map((v) => v.toFixed(1)).join(" ")}`).join("");
  const setEllipse = (node: SVGElement, at: Sample) => {
    const [x, y] = project(at.x, at.y);
    node.setAttribute("rx", (at.ellipse.major * scale).toFixed(2));
    node.setAttribute("ry", (at.ellipse.minor * scale).toFixed(2));
    node.setAttribute("transform", `translate(${x.toFixed(2)} ${y.toFixed(2)}) rotate(${(-(at.ellipse.angle + tilt) * DEG).toFixed(2)})`);
  };
  /** Seen from above, nose toward +x. Never smaller than can be read. */
  const robot = (className: string) => {
    const l = Math.max(15, 0.95 * scale);
    const w = 0.62 * l;
    return svg(
      "g",
      { class: className },
      svg("rect", { x: -l / 2, y: -w / 2, width: l, height: w, rx: 0.16 * l }),
      svg("path", { d: `M${0.08 * l} ${-0.24 * w}L${0.32 * l} 0L${0.08 * l} ${0.24 * w}` }),
    );
  };
  const placeRobot = (node: SVGElement, at: Pose) => {
    const [x, y] = project(at.x, at.y);
    node.setAttribute("transform", `translate(${x.toFixed(2)} ${y.toFixed(2)}) rotate(${(-(at.yaw + tilt) * DEG).toFixed(2)})`);
    return { x, y };
  };

  const indexAt = (t: number) => Math.round(t * GYRO_HZ);
  let moving: {
    ghosts: { atS: number; node: SVGElement }[];
    now: SVGElement;
    size: { line: SVGElement; label: SVGElement };
    driven: SVGElement;
    back: SVGElement;
    robot: SVGElement;
    swung: { side: 1 | -1; robot: SVGElement; label: SVGElement }[];
  } | null = null;

  /** Rebuilds what only depends on the drive and the stage size. */
  function build(): void {
    if (!drives || width === 0) return;
    const samples = drives[motion];
    height = stage.clientHeight;
    scale = Math.min(width / (VIEW.right - VIEW.left), height / (VIEW.up + VIEW.down));
    // The frame can be wider than the drive, which then stays in the middle.
    margin = (width - (VIEW.right - VIEW.left) * scale) / 2;
    tilt = (-RATE[motion] * BLIND_S) / 2;
    stage.setAttribute("viewBox", `0 0 ${width} ${height}`);

    const ghosts: { atS: number; node: SVGElement }[] = [];
    for (let atS = 0; atS < BLIND_S; atS += GHOST_EVERY_S) {
      const node = svg("ellipse", { class: "lpredict-earlier" });
      setEllipse(node, samples[indexAt(atS)]!);
      ghosts.push({ atS, node });
    }
    const fixes: SVGElement[] = [];
    for (let k = 0; k < 9; k++) {
      const [cx, cy] = project((-SPEED_MPS * GPS_EVERY * k) / GYRO_HZ, 0);
      fixes.push(svg("circle", { class: "lpredict-fix", cx, cy, r: k === 0 ? 5 : 2.5 }));
    }
    const [fixX, fixY] = project(0, 0);
    const fixLabel = svg(
      "text",
      // Clear of the path, which leaves to the right or down and to the right.
      motion === "turning"
        ? { class: "lpredict-label", x: fixX + 14, y: fixY - 12 }
        : { class: "lpredict-label", x: margin + 8, y: fixY + 0.7 * scale + 22 },
      "Last GPS fix",
    );
    const bar = 5 * scale;
    const barY = height - 16;
    const now = svg("ellipse", { class: "lpredict-now" });
    const size = {
      line: svg("path", { class: "lpredict-scale" }),
      label: svg("text", { class: "lpredict-label", "text-anchor": "end" }),
    };
    const driven = svg("path", { class: "lpredict-driven" });
    const back = svg("path", { class: "lpredict-back" });
    const swung = ([1, -1] as const).map((side) => ({
      side,
      robot: robot("lpredict-swung"),
      label: svg("text", { class: "lpredict-label" }),
    }));
    const marker = robot("lpredict-robot");
    stage.replaceChildren(
      svg("path", { class: "lpredict-ahead", d: line(samples.filter((_, i) => i % 20 === 0)) }),
      ...ghosts.map((g) => g.node),
      now,
      back,
      driven,
      ...fixes,
      fixLabel,
      ...swung.map((s) => s.robot),
      marker,
      size.line,
      size.label,
      ...swung.map((s) => s.label),
      svg("path", { class: "lpredict-scale", d: `M14 ${barY - 5}v5h${bar}v-5` }),
      svg("text", { class: "lpredict-label", x: 14 + bar + 8, y: barY + 2 }, "5 m"),
    );
    moving = { ghosts, now, size, driven, back, robot: marker, swung };
    draw();
  }

  /** Marks the half-length from center to tip, just behind the ellipse. */
  function drawSize({ line, label }: { line: SVGElement; label: SVGElement }, at: Sample, text: string): void {
    const { major, minor, angle } = at.ellipse;
    const [cx, cy] = project(at.x, at.y);
    // The end of the long axis that points up the page, as a screen direction.
    const turn = angle + tilt;
    const up = Math.sin(turn) < 0 ? -1 : 1;
    const along = { x: up * Math.cos(turn), y: -up * Math.sin(turn) };
    const shown = major * scale > 34 && along.y < -0.5;
    line.style.display = label.style.display = shown ? "" : "none";
    if (!shown) return;
    const back = { x: along.y, y: -along.x };
    const gap = minor * scale + 16;
    const point = (length: number, offset: number) =>
      `${(cx + along.x * length + back.x * offset).toFixed(1)} ${(cy + along.y * length + back.y * offset).toFixed(1)}`;
    const reach = major * scale;
    line.setAttribute("d", `M${point(0, gap - 5)}L${point(0, gap + 5)}M${point(0, gap)}L${point(reach, gap)}M${point(reach, gap - 5)}L${point(reach, gap + 5)}`);
    const [x, y] = point(reach / 2, gap + 8).split(" ");
    label.setAttribute("x", x!);
    label.setAttribute("y", String(Number(y) + 4));
    label.textContent = text;
  }

  /** Moves everything that depends on the chosen time. */
  function draw(): void {
    if (!drives || !moving) return;
    const samples = drives[motion];
    const index = indexAt(timeS);
    const at = samples[index]!;
    for (const { atS, node } of moving.ghosts) node.style.display = atS < timeS - 0.6 ? "" : "none";
    setEllipse(moving.now, at);
    moving.driven.setAttribute("d", line(samples.filter((_, i) => i <= index && (i % 20 === 0 || i === index))));
    moving.back.setAttribute("d", motion === "turning" ? line([samples[0]!, at]) : "");
    const here = placeRobot(moving.robot, at);
    for (const { side, robot: node, label } of moving.swung) {
      const k = side * HEADING_SDS;
      const spot = placeRobot(node, { x: at.x + k * at.swing.x, y: at.y + k * at.swing.y, yaw: at.yaw + k * at.yawSd });
      const apart = Math.hypot(spot.x - here.x, spot.y - here.y);
      // Too close together the outlines would only clutter the robot.
      node.style.display = apart > 24 ? "" : "none";
      label.style.display = apart > 34 ? "" : "none";
      const toLeft = spot.x > width - LABEL_PX;
      label.setAttribute("text-anchor", toLeft ? "end" : "start");
      label.setAttribute("x", (spot.x + (toLeft ? -1 : 1) * Math.max(20, scale)).toFixed(1));
      label.setAttribute("y", (spot.y + 4).toFixed(1));
      label.textContent = `Heading ${degrees(HEADING_SDS * at.yawSd, 0)} ${side === 1 ? "left" : "right"}`;
    }

    const length = meters(at.ellipse.major);
    const across = meters(at.ellipse.minor);
    halfLength.value.textContent = length;
    halfWidth.value.textContent = across;
    drawSize(moving.size, at, length);
    heading.value.textContent = degrees(at.yawSd);
    clock.textContent = seconds(timeS);
    slider.value = String(timeS);
    slider.setAttribute("aria-valuetext", `${seconds(timeS)}. Ellipse half-length ${length}, half-width ${across}.`);
    stage.setAttribute(
      "aria-label",
      `Top view of the robot ${seconds(timeS)} after its last GPS fix, driving ${motion === "straight" ? "straight" : "in a left turn"}. Its 95% position ellipse has a half-length of ${length} and a half-width of ${across}.`,
    );
  }

  // --------------------------------------------------------------- controls
  function setTime(t: number): void {
    timeS = Math.min(BLIND_S, Math.max(0, t));
    draw();
  }
  function choose(next: Motion): void {
    motion = next;
    motions[0]!.setAttribute("aria-pressed", String(next === "straight"));
    motions[1]!.setAttribute("aria-pressed", String(next === "turning"));
    build();
  }
  function stop(): void {
    cancelAnimationFrame(frame);
    frame = 0;
    play.textContent = "Play";
  }
  function start(): void {
    if (timeS >= BLIND_S) setTime(0);
    play.textContent = "Pause";
    let last = performance.now();
    const tick = (now: number) => {
      const elapsed = Math.min(0.1, Math.max(0, (now - last) / 1000));
      last = now;
      setTime(timeS + (elapsed * BLIND_S) / PLAY_S);
      if (timeS >= BLIND_S) stop();
      else frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
  }
  play.addEventListener("click", () => (frame ? stop() : start()));
  ignoreScrollTouch(slider);
  slider.addEventListener("input", () => {
    stop();
    setTime(Number(slider.value));
  });
  // Half a second per arrow key; the pointer keeps the finer 0.1 s step.
  slider.addEventListener("keydown", (event) => {
    const step = { ArrowRight: 0.5, ArrowUp: 0.5, ArrowLeft: -0.5, ArrowDown: -0.5 }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    stop();
    setTime(Math.round((timeS + step) * 10) / 10);
  });

  /** Dragging on the stage moves the robot to the nearest point of the path. */
  const drag = (event: PointerEvent) => {
    if (!drives) return;
    const box = stage.getBoundingClientRect();
    const px = event.clientX - box.left;
    const py = event.clientY - box.top;
    let best = 0;
    let bestDistance = Infinity;
    for (let i = 0; i < drives[motion].length; i += 10) {
      const p = drives[motion][i]!;
      const [x, y] = project(p.x, p.y);
      const distance = Math.hypot(x - px, y - py);
      if (distance < bestDistance) [best, bestDistance] = [i, distance];
    }
    stop();
    setTime(best / GYRO_HZ);
  };
  dragSideways(stage, { read: () => timeS, restore: setTime, apply: drag });

  // -------------------------------------------------------------- lifecycle
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  const applyMotion = () => {
    play.hidden = reduced.matches;
    if (reduced.matches) stop();
  };
  applyMotion();
  reduced.addEventListener("change", applyMotion);

  const observer = new ResizeObserver(([entry]) => {
    const next = Math.round(entry!.contentRect.width);
    if (next === width) return;
    width = next;
    build();
  });
  observer.observe(stage);

  const unwatch = app.store.watch(
    (s) => s.phase,
    (phase) => {
      if (drives) return;
      if (app.engine) {
        try {
          drives = { straight: drive(app.engine, RATE.straight), turning: drive(app.engine, RATE.turning) };
          status.hidden = true;
          slider.disabled = false;
          play.disabled = false;
          build();
        } catch (error) {
          status.textContent = `The filter refused this drive: ${error instanceof Error ? error.message : String(error)}`;
        }
      } else if (phase === "error") {
        status.textContent = "The C++ filter did not load, so there is nothing to draw here.";
      }
    },
  );

  return {
    destroy() {
      stop();
      unwatch();
      observer.disconnect();
      reduced.removeEventListener("change", applyMotion);
      article.remove();
      delete root.dataset.explainer;
    },
  };
}
