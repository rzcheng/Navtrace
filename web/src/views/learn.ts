import "../styles/learn.css";
import type { App, Mounted } from "../core/app.ts";
import type { RunResult } from "../core/contract.ts";
import { GRID_STEP_US, SENSOR, STATE, STATE_SIZE } from "../core/contract.ts";
import { docUrl } from "../data/published.ts";
import { mountBias } from "../learn/bias.ts";
import { drawer, sym } from "../learn/equation.ts";
import { mountGate } from "../learn/gate.ts";
import { mountPredict } from "../learn/predict.ts";
import { mountUpdate } from "../learn/update.ts";
import { el, svg } from "../ui/dom.ts";
import { fixed, seconds } from "../ui/format.ts";
import { ignoreScrollTouch } from "../ui/touch-range.ts";

const MODEL_URL = docUrl("model.md");

// ----------------------------------------------------- the opening figure

/** The figure covers 0 <= t < 1 s, in steps of the 100 Hz gyro. */
const SECOND_US = 1_000_000;
const STEPS = SECOND_US / GRID_STEP_US;
/** The first moment after the start at which all three sensors report. */
const FIRST_STEP = 20;
const PLAY_SECONDS = 10;

/** Drawing units of a lane. Stretched to fit, so only line widths are fixed. */
const LANE = { width: 1000, height: 60 };

interface Reading {
  step: number;
  /** Height of the mark in the lane, 0 at the top. */
  y: number;
  text: string;
}

interface Opening {
  gyro: Reading[];
  wheel: Reading[];
  gps: Reading[];
  /** Basic EKF speed standard deviation after each step's readings, m/s. */
  speedStd: number[];
}

const laneX = (step: number) => (step / STEPS) * LANE.width;

/** Reads the first second out of the current run. Nothing here is redrawn data. */
function readOpening({ recording, methods }: RunResult): Opening {
  const { sensors } = recording;
  const rows: Record<"gyro" | "wheel" | "gps", number[]> = { gyro: [], wheel: [], gps: [] };
  for (let i = 0; i < sensors.count && sensors.tUs[i]! < SECOND_US; i++) {
    const kind = sensors.kind[i];
    (kind === SENSOR.GYRO ? rows.gyro : kind === SENSOR.WHEEL ? rows.wheel : rows.gps).push(i);
  }
  const step = (i: number) => Math.round(sensors.tUs[i]! / GRID_STEP_US);
  const scaled = (indexes: number[], unit: string, digits: number): Reading[] => {
    const values = indexes.map((i) => sensors.z1[i]!);
    const low = Math.min(...values);
    const span = Math.max(...values) - low || 1;
    return indexes.map((i, k) => ({
      step: step(i),
      y: LANE.height - 12 - ((values[k]! - low) / span) * (LANE.height - 24),
      text: `${fixed(values[k], digits)} ${unit}`,
    }));
  };
  const cov = methods.ekf.run.cov!;
  const variance = STATE.SPEED * STATE_SIZE + STATE.SPEED;
  return {
    gyro: scaled(rows.gyro, "rad/s", 3),
    wheel: scaled(rows.wheel, "m/s", 2),
    gps: rows.gps.map((i) => ({
      step: step(i),
      y: LANE.height / 2,
      text: `(${fixed(sensors.z1[i])}, ${fixed(sensors.z2[i])}) m`,
    })),
    speedStd: Array.from({ length: STEPS }, (_, k) => Math.sqrt(cov[k * STATE_SIZE ** 2 + variance]!)),
  };
}

const laneSvg = (...children: Node[]) =>
  svg(
    "svg",
    { class: "learn-lane-plot", viewBox: `0 0 ${LANE.width} ${LANE.height}`, preserveAspectRatio: "none", "aria-hidden": "true" },
    ...children,
  );

interface Lane {
  node: HTMLElement;
  load(readings: Reading[]): void;
  /** Returns whether a reading arrives at exactly this step. */
  show(step: number): boolean;
}

/** One sensor's lane: a painted mark for each reading, in arrival order. */
function sensorLane(name: string, quantity: string, kind: "gyro" | "wheel" | "gps"): Lane {
  const half = kind === "gps" ? 22 : 9;
  const coming = svg("path", { class: "learn-mark learn-mark-coming" });
  const arrived = svg("path", { class: "learn-mark" });
  const now = svg("path", { class: "learn-mark learn-mark-now" });
  const value = el("span", { class: "learn-lane-value num" });
  const node = el(
    "div",
    { class: `learn-lane learn-lane-${kind}` },
    el("p", { class: "learn-lane-head" }, el("strong", {}, name), el("span", { class: "learn-lane-what" }, quantity), value),
    laneSvg(coming, arrived, now),
  );
  let readings: Reading[] = [];
  const marks = (list: Reading[]) =>
    list.map((r) => `M${laneX(r.step)} ${(r.y - half).toFixed(1)}v${2 * half}`).join("");
  return {
    node,
    load(next) {
      readings = next;
    },
    show(step) {
      const past = readings.filter((r) => r.step <= step);
      const latest = past.at(-1);
      const arriving = latest?.step === step;
      arrived.setAttribute("d", marks(past));
      coming.setAttribute("d", marks(readings.slice(past.length)));
      now.setAttribute("d", arriving ? marks([latest!]) : "");
      value.textContent = latest?.text ?? (readings.length ? "none yet" : "none here");
      return arriving;
    },
  };
}

/** A circuit seen from above. Three sensor lanes join it just before Correct. */
function loopRoad(): SVGElement {
  return svg(
    "svg",
    { class: "learn-loop-road", viewBox: "0 -4 460 296", "aria-hidden": "true" },
    svg(
      "g",
      { class: "learn-loop-feed" },
      svg("path", { class: "learn-paint", d: "M0 -2C58 -2 90 58 90 144M0 290C90 290 128 268 214 268" }),
      svg("path", { class: "learn-paint learn-paint-dash", d: "M0 96C44 98 68 120 84 158M0 192C40 193 74 202 106 220" }),
      svg("path", { class: "learn-paint learn-paint-give", d: "M90 144A124 124 0 0 0 214 268" }),
    ),
    svg("path", { class: "learn-paint learn-loop-closed", d: "M90 144A124 124 0 0 0 214 268" }),
    svg("path", { class: "learn-paint", d: "M214 268H316A124 124 0 0 0 316 20H214A124 124 0 0 0 90 144" }),
    svg("rect", { class: "learn-paint", x: 146, y: 76, width: 238, height: 136, rx: 68 }),
    svg("text", { class: "learn-road-word", x: 278, y: 56, "text-anchor": "middle" }, "Predict"),
    svg("path", { class: "learn-road-arrow", d: "M226 48h-24v-7l-18 10 18 10v-7h24z" }),
    svg("text", { class: "learn-road-word", x: 252, y: 248, "text-anchor": "middle" }, "Correct"),
    svg("path", { class: "learn-road-arrow", d: "M304 237h24v-7l18 10-18 10v-7h-24z" }),
    svg("g", { transform: "translate(412 144) rotate(-90) scale(0.38)" }, robotFromAbove()),
  );
}

function mountOpening(app: App): Mounted & { node: HTMLElement } {
  const lanes = {
    gyro: sensorLane("Gyro", "turn rate", "gyro"),
    wheel: sensorLane("Wheel", "speed", "wheel"),
    gps: sensorLane("GPS", "position", "gps"),
  };
  const area = svg("path", { class: "learn-std-area" });
  const line = svg("path", { class: "learn-std-line" });
  const stdValue = el("span", { class: "learn-lane-value num" });
  const output = el(
    "div",
    { class: "learn-lane learn-lane-out" },
    el(
      "p",
      { class: "learn-lane-head" },
      el("strong", {}, "Basic EKF"),
      el("span", { class: "learn-lane-what" }, "speed uncertainty, 1 std dev"),
      stdValue,
    ),
    laneSvg(area, line),
  );

  const slider = el("input", {
    class: "learn-scrub",
    type: "range",
    min: 0,
    max: STEPS - 1,
    step: 1,
    value: FIRST_STEP,
    disabled: true,
    "aria-label": "Moment in the first second",
  });
  const play = el("button", { class: "btn btn-primary learn-play", type: "button", disabled: true }, "Play");
  const clock = el("p", { class: "learn-clock num" });
  /** Only while there is no recording to draw. */
  const waiting = el("p", {});
  const plates = {
    gyro: el("li", {}, "Gyro"),
    wheel: el("li", {}, "Wheel"),
    gps: el("li", {}, "GPS"),
  };
  const now = el("div", { class: "learn-now" }, clock, waiting, el("ul", {}, plates.gyro, plates.wheel, plates.gps));
  const origin = el("p", { class: "learn-origin small" });

  const node = el(
    "figure",
    { class: "learn-opening", "aria-label": "The filter's loop, shown on the first second of the current recording" },
    el(
      "div",
      { class: "learn-road" },
      el("div", { class: "learn-lanes" }, lanes.gyro.node, lanes.wheel.node, lanes.gps.node),
      el(
        "div",
        { class: "learn-axis small", "aria-hidden": "true" },
        ...[0, 0.2, 0.4, 0.6, 0.8, 1].map((t) => el("span", { style: { left: `${t * 100}%` } }, t === 0 ? "0" : seconds(t))),
      ),
      el("div", { class: "learn-scrub-row" }, slider),
      output,
      el("div", { class: "learn-playhead", "aria-hidden": "true" }, el("span", {})),
    ),
    el("div", { class: "learn-loop" }, loopRoad(), now),
    el("div", { class: "learn-play-row" }, play, el("span", { class: "small" }, `1/${PLAY_SECONDS} speed`), origin),
  );

  let opening: Opening | null = null;
  let step = FIRST_STEP;
  let frame = 0;

  function show(next: number): void {
    step = next;
    const timeS = (step * GRID_STEP_US) / 1e6;
    node.style.setProperty("--at", String(step / STEPS));
    clock.textContent = seconds(timeS, 2);
    if (!opening) return;
    const here = { gyro: lanes.gyro.show(step), wheel: lanes.wheel.show(step), gps: lanes.gps.show(step) };
    const names: string[] = [];
    for (const id of ["gyro", "wheel", "gps"] as const) {
      plates[id].toggleAttribute("data-on", here[id]);
      if (here[id]) names.push(id === "gps" ? "GPS" : id);
    }
    stdValue.textContent = `${fixed(opening.speedStd[step], 3)} m/s`;
    if (slider.valueAsNumber !== step) slider.value = String(step);
    slider.setAttribute("aria-valuetext", `${seconds(timeS, 2)}, correcting with ${names.join(", ")}`);
  }

  function load(result: RunResult | null, failed: boolean): void {
    opening = result && readOpening(result);
    slider.disabled = play.disabled = opening === null;
    node.toggleAttribute("data-empty", opening === null);
    if (!result || !opening) {
      stop();
      waiting.textContent = failed ? "The C++ filter did not load" : "Loading the C++ filter";
      origin.replaceChildren();
      return;
    }
    waiting.textContent = "";
    lanes.gyro.load(opening.gyro);
    lanes.wheel.load(opening.wheel);
    lanes.gps.load(opening.gps);
    // The lane's floor is zero, so heights compare fairly.
    const top = Math.max(...opening.speedStd) * 1.08;
    const trace = opening.speedStd
      .map((std, k) => `${k ? "L" : "M"}${laneX(k)} ${(LANE.height * (1 - std / top)).toFixed(2)}`)
      .join("");
    line.setAttribute("d", trace);
    area.setAttribute("d", `${trace}V${LANE.height}H0Z`);
    origin.replaceChildren(
      el("span", { class: "tag-live" }, "Live demo"),
      `First second in the Lab, seed ${result.recording.spec.seed}`,
    );
    show(step);
  }

  function stop(): void {
    cancelAnimationFrame(frame);
    frame = 0;
    play.textContent = "Play";
  }

  function toggle(): void {
    if (frame) return stop();
    const from = step >= STEPS - 1 ? 0 : step;
    play.textContent = "Pause";
    let started = 0;
    const tick = (ms: number) => {
      started ||= ms;
      const next = Math.min(STEPS - 1, from + Math.floor(((ms - started) / 1000 / PLAY_SECONDS) * STEPS));
      if (next !== step) show(next);
      if (next >= STEPS - 1) stop();
      else frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
  }

  const scrub = () => {
    stop();
    show(slider.valueAsNumber);
  };
  play.addEventListener("click", toggle);
  ignoreScrollTouch(slider);
  slider.addEventListener("input", scrub);
  show(step);
  const refresh = () => {
    const { result, phase } = app.store.get();
    load(result, phase === "error");
  };
  const unwatch = [app.store.watch((s) => s.result, refresh), app.store.watch((s) => s.phase === "error", refresh)];

  return {
    node,
    destroy() {
      stop();
      for (const off of unwatch) off();
      node.remove();
    },
  };
}

// ------------------------------------------------------------- the state

/** The robot from above, nose to the right, about 150 by 105 units. */
function robotFromAbove(): SVGElement {
  const wheel = (x: number, y: number) => svg("rect", { class: "learn-bot-dark", x: x - 24, y: y - 9, width: 48, height: 18, rx: 5 });
  return svg(
    "g",
    { class: "learn-bot" },
    wheel(-43, -45),
    wheel(43, -45),
    wheel(-43, 45),
    wheel(43, 45),
    svg("path", { class: "learn-bot-shell", d: "M-66 -38H50Q74 -30 74 0T50 38H-66Q-74 38 -74 30V-30Q-74 -38 -66 -38Z" }),
    svg("path", { class: "learn-bot-line", d: "M44 -34Q56 0 44 34" }),
    svg("circle", { class: "learn-bot-dark", r: 13, cx: -40 }),
  );
}

/** A symbol, its name, and under them a plate naming the sensor that sees it. */
function stateLabel(x: number, y: number, main: string, sub: string, name: string, sensor: string): SVGElement {
  const seen = sensor !== "";
  const plate = sensor || "No sensor";
  const width = 16 + plate.length * 10.5;
  return svg(
    "g",
    {},
    svg(
      "text",
      { x, y },
      svg("tspan", { class: "learn-draw-symbol" }, main),
      sub ? svg("tspan", { class: "learn-draw-sub", dy: 5 }, sub) : null,
      svg("tspan", { class: "learn-draw-name", dx: 7, dy: sub ? -5 : 0 }, name),
    ),
    svg("rect", { class: `learn-draw-plate${seen ? "" : " is-none"}`, x, y: y + 11, width, height: 27, rx: 3 }),
    svg("text", { class: `learn-draw-sensor${seen ? "" : " is-none"}`, x: x + width / 2, y: y + 31, "text-anchor": "middle" }, plate),
  );
}

/** Where each state variable lives on the robot. An illustration, not data. */
function stateDrawing(): SVGElement {
  const turn = 28;
  const [x, y] = [300, 226];
  const angle = (-turn * Math.PI) / 180;
  const at = (r: number, a = angle) => `${(x + r * Math.cos(a)).toFixed(1)} ${(y + r * Math.sin(a)).toFixed(1)}`;
  const arrowhead = (id: string) =>
    svg(
      "marker",
      { id, viewBox: "0 0 10 10", refX: 8, refY: 5, markerWidth: 5, markerHeight: 5, orient: "auto-start-reverse" },
      svg("path", { d: "M0 0L10 5L0 10Z" }),
    );
  return svg(
    "svg",
    {
      class: "learn-draw",
      viewBox: "44 14 596 416",
      role: "img",
      "aria-label":
        "Illustration of the robot from above on x and y axes. GPS measures position, read off the axes. The wheel measures speed, out of the nose. The gyro measures turn rate, counterclockwise, plus its own bias. No sensor measures heading, the angle from the x axis.",
    },
    svg("defs", {}, arrowhead("learn-arrow")),
    svg("path", { class: "learn-draw-axis", d: "M56 400H584M56 400V24", "marker-end": "url(#learn-arrow)" }),
    svg("path", { class: "learn-draw-axis", d: "M56 400H584", "marker-end": "url(#learn-arrow)" }),
    svg("text", { x: 580, y: 424, "text-anchor": "end" }, "world x"),
    svg("text", { x: 68, y: 32 }, "world y"),
    svg("path", { class: "learn-draw-drop", d: `M${x} ${y}V400M${x} ${y}H56` }),
    svg("path", { class: "learn-draw-tick", d: `M${x} 392V408M48 ${y}H64` }),
    stateLabel(x + 14, 352, "p", "x", "position", "GPS"),
    stateLabel(72, y - 54, "p", "y", "position", "GPS"),
    svg("path", { class: "learn-draw-drop", d: `M${x} ${y}H520` }),
    svg("g", { transform: `translate(${x} ${y}) rotate(${-turn})` }, robotFromAbove()),
    svg("path", { class: "learn-draw-arc", d: `M${at(178, 0)}A178 178 0 0 0 ${at(178)}`, "marker-end": "url(#learn-arrow)" }),
    stateLabel(490, 176, "yaw", "", "heading", ""),
    svg("path", { class: "learn-draw-move", d: `M${at(80)}L${at(212)}`, "marker-end": "url(#learn-arrow)" }),
    stateLabel(506, 92, "v", "", "speed", "Wheel"),
    svg("path", {
      class: "learn-draw-move",
      d: `M${at(112, angle - 0.75)}A112 112 0 0 0 ${at(112, angle - 1.95)}`,
      "marker-end": "url(#learn-arrow)",
    }),
    stateLabel(222, 62, "\u03c9", "", "turn rate", "Gyro"),
    svg("path", { class: "learn-draw-lead", d: `M${at(-40)}L226 316` }),
    stateLabel(122, 326, "b", "", "gyro bias", "Gyro"),
    svg("circle", { class: "learn-draw-center", cx: x, cy: y, r: 5 }),
  );
}

const gyroReading = () => el("span", {}, "Gyro: ", sym("\u03c9"), " + ", sym("b"));

/** Symbols as in docs/model.md. */
const STATE_ROWS: [(Node | string)[], string, string, Node | string][] = [
  [[sym("p", "x"), ", ", sym("p", "y")], "Position", "m", "GPS"],
  [[sym("yaw")], "Heading from the x axis", "rad", "No sensor"],
  [[sym("v")], "Forward speed", "m/s", "Wheel"],
  [[sym("\u03c9")], "Turn rate", "rad/s", gyroReading()],
  [[sym("b")], "Gyro bias", "rad/s", gyroReading()],
];

function stateSection(): HTMLElement {
  return el(
    "section",
    { class: "learn-band", "aria-labelledby": "learn-state-title" },
    el(
      "div",
      { class: "learn-inner learn-state" },
      el(
        "div",
        { class: "learn-side" },
        el("h2", { id: "learn-state-title" }, "Six numbers describe the robot"),
        el("p", {}, "The filter also keeps how unsure it is of each one, in a 6 by 6 covariance matrix."),
        drawer("Symbols and units", stateTable()),
      ),
      el("figure", { class: "learn-draw-figure" }, stateDrawing()),
    ),
  );
}

const stateTable = () =>
  el(
    "table",
    { class: "learn-state-table" },
    el("caption", { class: "visually-hidden" }, "The six state variables"),
    el(
      "thead",
      {},
      el("tr", {}, ...["Symbol", "Meaning", "Unit", "Measured by"].map((t) => el("th", { scope: "col" }, t))),
    ),
    el(
      "tbody",
      {},
      ...STATE_ROWS.map(([name, meaning, unit, by]) =>
        el(
          "tr",
          {},
          el("th", { scope: "row" }, ...name),
          el("td", {}, meaning),
          el("td", { class: "num" }, unit),
          el("td", {}, by),
        ),
      ),
    ),
  );

// --------------------------------------------------------- the explainers

interface Explainer {
  id: string;
  mount: (root: HTMLElement, app: App) => Mounted;
}

const EXPLAINERS: Explainer[] = [
  { id: "predict", mount: mountPredict },
  { id: "update", mount: mountUpdate },
  { id: "gate", mount: mountGate },
  { id: "bias", mount: mountBias },
];

/** Mounts anything still waiting this long after the page opens. */
const MOUNT_ALL_MS = 1500;
const MOUNT_GAP_MS = 400;

/**
 * Mounts each explainer as it nears the window. A timer then mounts the rest
 * one at a time, so none stays blank if the observer never reports.
 */
function mountExplainers(app: App): Mounted & { nodes: HTMLElement[] } {
  const mounted: Mounted[] = [];
  const waiting = new Map<Element, Explainer>();
  const nodes = EXPLAINERS.map((explainer) => {
    const slot = el(
      "div",
      { class: `learn-inner learn-slot learn-slot-${explainer.id}` },
      el("p", { class: "muted" }, "Loading this section."),
    );
    waiting.set(slot, explainer);
    return el("section", { class: "learn-band" }, slot);
  });

  function open(slot: Element): void {
    const explainer = waiting.get(slot);
    if (!explainer) return;
    waiting.delete(slot);
    observer?.unobserve(slot);
    const host = el("div", {});
    slot.replaceChildren(host);
    try {
      mounted.push(explainer.mount(host, app));
      slot.classList.add("is-open");
    } catch (error) {
      console.error(error);
      slot.replaceChildren(el("p", { role: "alert" }, "This section could not start. The rest of the page still works."));
    }
  }

  const observer =
    "IntersectionObserver" in window
      ? new IntersectionObserver(
          (entries) => {
            for (const entry of entries) if (entry.isIntersecting) open(entry.target);
          },
          { rootMargin: "600px 0px" },
        )
      : null;
  for (const slot of waiting.keys()) observer?.observe(slot);

  const openNext = () => {
    const [slot] = waiting.keys();
    if (!slot) return;
    open(slot);
    timer = window.setTimeout(openNext, MOUNT_GAP_MS);
  };
  let timer = window.setTimeout(openNext, MOUNT_ALL_MS);

  return {
    nodes,
    destroy() {
      clearTimeout(timer);
      observer?.disconnect();
      waiting.clear();
      for (const part of mounted) part.destroy();
    },
  };
}

// ----------------------------------------------------------------- limits

/** 64 units high, starting at `left` so that it lines up with the words. Class "a" is the part the filter gets wrong. */
const limitDrawing = (left: number, children: SVGElement[]) =>
  svg("svg", { class: "learn-limit-draw", viewBox: `${left} 0 120 64`, "aria-hidden": "true" }, ...children);
const stroke = (d: string, kind = "") => svg("path", { class: kind, d });
const dot = (cx: number, cy: number, r: number, kind = "") => svg("circle", { class: kind, cx, cy, r });
const smallRobot = (x: number, y: number, size = 0.3) =>
  svg("g", { transform: `translate(${x} ${y}) scale(${size})` }, robotFromAbove());

const LIMITS: [name: string, words: string, left: number, drawing: SVGElement[]][] = [
  [
    "Real drives",
    "Simulated runs only. Not for navigation.",
    25,
    [stroke("M26 6H94V48H26ZM48 60H72M60 48V60"), stroke("M34 40C46 40 46 18 60 18S74 34 86 14", "dash")],
  ],
  [
    "Wheel slip",
    "Would mislead it. Never simulated here.",
    9,
    [stroke("M10 56H110"), dot(66, 34, 22), dot(66, 34, 4, "solid"), stroke("M52 34A14 14 0 0 1 78 27M79 18V28H69"), stroke("M12 48H32M20 40H36", "a")],
  ],
  [
    "Sideways motion",
    "Assumed never to happen.",
    36,
    [smallRobot(60, 22), stroke("M60 42V60M53 53L60 60L67 53", "a")],
  ],
  [
    "Hills",
    "Flat ground: no height, pitch or roll.",
    7,
    [stroke("M8 58H112L74 22Z"), svg("g", { transform: "translate(44 33) rotate(-29)" }, stroke("M-15 -13H9Q15 -13 15 -4H-15Z"), dot(-8, 0, 5, "solid"), dot(8, 0, 5, "solid"))],
  ],
  [
    "Sensor placement",
    "All calibrated, all at one point.",
    20,
    [smallRobot(60, 32, 0.52), dot(39, 32, 7, "a"), dot(66, 18, 5, "a"), dot(86, 40, 5, "a")],
  ],
  [
    "Late readings",
    "Refused, not sorted in.",
    9,
    [stroke("M10 50H110M24 38V50M48 38V50M96 38V50"), stroke("M72 38V50", "a dash"), stroke("M108 34C104 12 80 12 73 30M69 21L72.500 31L82 27", "a")],
  ],
  [
    "Recovery",
    "Nothing resets it after a wrong rejection.",
    13,
    [svg("ellipse", { class: "dash", cx: 38, cy: 36, rx: 24, ry: 14 }), dot(38, 36, 4, "solid"), dot(90, 24, 11), stroke("M85 19L95 29M95 19L85 29", "a")],
  ],
  [
    "Self-check",
    "It can be confident and wrong.",
    21,
    [svg("ellipse", { cx: 34, cy: 34, rx: 12, ry: 7 }), dot(34, 34, 3, "solid"), stroke("M52 34H76", "a dash"), stroke("M92 24L102 34L92 44L82 34Z")],
  ],
];

const limitsSection = () =>
  el(
    "section",
    { class: "learn-band", "aria-labelledby": "learn-limits-title" },
    el(
      "div",
      { class: "learn-inner" },
      el("h2", { id: "learn-limits-title" }, "What this model leaves out"),
      el(
        "ul",
        { class: "learn-limits" },
        ...LIMITS.map(([name, words, left, drawing]) => el("li", {}, limitDrawing(left, drawing), el("h3", {}, name), el("p", {}, words))),
      ),
      el("a", { class: "small", href: MODEL_URL, target: "_blank", rel: "noopener" }, "Equations and assumptions"),
    ),
  );

const closing = () =>
  el(
    "div",
    { class: "learn-end" },
    el("div", { class: "learn-inner" }, el("a", { class: "btn btn-primary", href: "#tour" }, "Take the guided tour")),
  );

/** Short visual explainers of the EKF, read top to bottom. */
export function mountLearn(root: HTMLElement, app: App): Mounted {
  root.dataset.module = "learn";
  const opening = mountOpening(app);
  const explainers = mountExplainers(app);
  const page = el(
    "div",
    { class: "learn" },
    el(
      "header",
      { class: "learn-top" },
      el(
        "div",
        { class: "learn-inner" },
        el("h1", {}, "How the filter works"),
        opening.node,
      ),
    ),
    stateSection(),
    ...explainers.nodes,
    limitsSection(),
    closing(),
  );
  root.append(page);
  return {
    destroy() {
      opening.destroy();
      explainers.destroy();
      page.remove();
    },
  };
}
