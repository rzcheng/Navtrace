import "../styles/learn-bias.css";
import type { App, Mounted } from "../core/app.ts";
import type { Engine, MethodId, SensorLog, Truth } from "../core/contract.ts";
import { GRID_STEP_US, SENSOR, STATE, STATE_SIZE } from "../core/contract.ts";
import { DEFAULT_SPEC, FILTER_CONF } from "../core/config.ts";
import { docUrl } from "../data/published.ts";
import { buildRecording } from "../sim/recording.ts";
import { el, svg } from "../ui/dom.ts";
import { fixed, meters } from "../ui/format.ts";
import { IDENTITY } from "../ui/identity.ts";

/** The figure covers the first part of the 60 s recording. */
const SHOWN_S = 30;
const GPS_S = { min: 2, max: 20, start: 2 };
const STEP_S = GRID_STEP_US / 1e6;

/** Bias axis in rad/s, shared by both charts so the bands compare directly. */
const BIAS = { low: -0.04, high: 0.04, ticks: [-0.03, 0, 0.03] };
const CHART = { height: 176, left: 46, right: 10, top: 10, bottom: 26 };
/** Plotted points are this many 100 Hz samples apart, or 0.04 s. */
const DRAW_EVERY = 4;

/** One estimator run, one entry per 100 Hz sample from 0 to SHOWN_S. */
interface Drive {
  px: Float64Array;
  py: Float64Array;
  yaw: Float64Array;
  bias: Float64Array;
  /** Square root of P55, the filter's own standard deviation for the bias. */
  biasSd: Float64Array | null;
  /** Distance to the simulated position at the last sample, in meters. */
  missM: number;
}

const LAST = Math.round(SHOWN_S / STEP_S);

/** The rows a filter would get if GPS went silent at `gpsS` seconds. */
function withholdGps(log: SensorLog, gpsS: number): SensorLog {
  const rows: number[] = [];
  for (let i = 0; i < log.count && log.tUs[i]! <= SHOWN_S * 1e6; i++) {
    if (log.kind[i] !== SENSOR.GPS || log.tUs[i]! < gpsS * 1e6) rows.push(i);
  }
  const pick = (column: Float64Array) => Float64Array.from(rows, (i) => column[i]!);
  return {
    count: rows.length,
    tUs: pick(log.tUs),
    kind: Uint8Array.from(rows, (i) => log.kind[i]!),
    z1: pick(log.z1),
    z2: pick(log.z2),
    r11: pick(log.r11),
    r12: pick(log.r12),
    r22: pick(log.r22),
  };
}

function drive(engine: Engine, method: MethodId, log: SensorLog, truth: Truth): Drive {
  const raw = engine.replay(method, log, FILTER_CONF);
  // Keep the last row at each time, after all same-time readings.
  const rows: number[] = [];
  for (let i = 0; i < raw.count; i++) if (raw.tUs[i + 1] !== raw.tUs[i]) rows.push(i);
  const read = (index: number) => Float64Array.from(rows, (row) => raw.state[row * STATE_SIZE + index]!);
  const px = read(STATE.PX);
  const py = read(STATE.PY);
  const p55 = STATE.BIAS * STATE_SIZE + STATE.BIAS;
  const { cov } = raw;
  return {
    px,
    py,
    yaw: read(STATE.YAW),
    bias: read(STATE.BIAS),
    biasSd: cov && Float64Array.from(rows, (row) => Math.sqrt(cov[row * STATE_SIZE * STATE_SIZE + p55]!)),
    missM: Math.hypot(px[LAST]! - truth.px[LAST]!, py[LAST]! - truth.py[LAST]!),
  };
}

const perSecond = (value: number) => `${fixed(value, 4)} rad/s`;

/** Interactive explainer: GPS over time separates turning from gyro bias. */
export function mountBias(root: HTMLElement, app: App): Mounted {
  root.dataset.explainer = "bias";
  const trueBias = DEFAULT_SPEC.gyroBiasRadps;

  let gpsS = GPS_S.start;
  let runs: ReturnType<typeof prepare> | null = null;

  const slider = el("input", {
    type: "range", id: "lbias-gps", min: GPS_S.min, max: GPS_S.max, step: 1, value: gpsS, disabled: true,
    oninput: () => choose(Number(slider.value)),
  });
  const chosen = el("output", { class: "lbias-chosen", for: "lbias-gps" }, `${gpsS} s`);
  const status = el("p", { class: "lbias-status", role: "status" }, "Running the C++ filter\u2026");
  const full = createChart("GPS the whole time", trueBias);
  const cut = createChart("", trueBias, (t) => choose(Math.round(t)));
  const map = createMap();

  const italic = (text: string) => el("i", {}, text);
  const term = (symbol: Node, words: string) => el("div", {}, el("dt", {}, symbol), el("dd", {}, words));

  const article = el(
    "article",
    { class: "lbias", "aria-labelledby": "lbias-title" },
    el(
      "div",
      { class: "lbias-intro" },
      el(
        "div",
        { class: "lbias-text" },
        el("h2", { id: "lbias-title" }, "The gyro cannot tell a turn from its own bias"),
        el(
          "p",
          {},
          "A gyro reports turn rate plus a steady error, its bias. One reading cannot say which part is which. " +
            "GPS over time can: if the fixes show the robot driving straight, any turning the gyro reports is bias.",
        ),
        el(
          "p",
          {},
          "This works only while the robot moves. Parked, GPS does not reliably reveal heading or bias. " +
            "Once GPS stops, the bias the filter has not found keeps bending its path. Dead reckoning never uses GPS, so all of its bias stays.",
        ),
      ),
      el(
        "div",
        { class: "lbias-equation" },
        el("p", { class: "lbias-formula" }, italic("h"), "(", italic("s"), ") = ", italic("\u03c9"), " + ", italic("b")),
        el(
          "dl",
          {},
          term(el("span", {}, italic("h"), "(", italic("s"), ")"), "gyro reading the filter expects"),
          term(italic("\u03c9"), "turn rate"),
          term(italic("b"), "gyro bias"),
        ),
      ),
    ),
    el(
      "figure",
      { class: "lbias-figure" },
      el(
        "div",
        { class: "lbias-control" },
        el("span", { class: "tag-live" }, "Live demo"),
        el("div", { class: "lbias-control-head" }, el("label", { for: "lbias-gps" }, "Seconds of GPS the filter gets"), chosen),
        slider,
        el("div", { class: "lbias-ticks", "aria-hidden": "true" }, ...[2, 5, 8, 11, 14, 17, 20].map((t) => el("span", {}, String(t)))),
      ),
      status,
      el(
        "div",
        { class: "lbias-charts" },
        el(
          "ul",
          { class: "lbias-key" },
          el("li", {}, swatch("estimate"), "Estimated bias, one standard deviation either side"),
          el("li", {}, swatch("true"), `True bias, ${trueBias} rad/s`),
        ),
        cut.node,
        full.node,
      ),
      map.node,
      el(
        "figcaption",
        { class: "small muted" },
        `Estimates and bands come from the C++ filter running in this browser, on the first ${SHOWN_S} s of the nominal recording, ` +
          `development seed ${DEFAULT_SPEC.seed}. The page compares them with the simulated truth, which the filter never sees. ` +
          "The band is the filter\u2019s own uncertainty. While it is wide, an estimate near the truth can be chance. " +
          "Heading error and sensor noise also add to the distance off course. Model: ",
        el("a", { href: docUrl("model.md"), target: "_blank", rel: "noopener" }, "docs/model.md"),
        ".",
      ),
    ),
  );
  root.append(article);

  /** Runs what never changes, and caches one run per slider position. */
  function prepare(engine: Engine) {
    const { truth, sensors, fixes } = buildRecording(DEFAULT_SPEC);
    const everything = withholdGps(sensors, Infinity);
    const cache = new Map<number, Drive>();
    const withGpsFor = (s: number): Drive => {
      let run = cache.get(s);
      if (!run) cache.set(s, (run = drive(engine, "ekf", withholdGps(sensors, s), truth)));
      return run;
    };
    return {
      truth,
      fixes,
      dr: drive(engine, "dr", everything, truth),
      full: drive(engine, "ekf", everything, truth),
      withGpsFor,
    };
  }

  function choose(next: number): void {
    const value = Math.min(GPS_S.max, Math.max(GPS_S.min, next));
    if (value === gpsS || !runs) return;
    gpsS = value;
    draw();
  }

  function draw(): void {
    chosen.textContent = `${gpsS} s`;
    slider.value = String(gpsS);
    cut.setTitle(`GPS for the first ${gpsS} s`);
    if (!runs) return;
    try {
      const run = runs.withGpsFor(gpsS);
      cut.show(run, gpsS);
      map.show({ ...runs, ekf: run, gpsS, trueBias });
      const at = `Estimate ${perSecond(run.bias[LAST]!)}, plus or minus ${fixed(run.biasSd![LAST]!, 4)}`;
      slider.setAttribute("aria-valuetext", `${gpsS} seconds. ${at}. Off course by ${meters(run.missM, 1)} at ${SHOWN_S} s.`);
    } catch (error) {
      fail(error);
    }
  }

  function fail(error: unknown): void {
    status.hidden = false;
    status.textContent = `The filter refused this run: ${error instanceof Error ? error.message : String(error)}`;
  }

  draw();
  const resize = new ResizeObserver(() => {
    full.resize();
    cut.resize();
    map.resize();
  });
  for (const part of [full, cut, map]) resize.observe(part.plot);

  const unwatch = app.store.watch(
    (s) => s.phase,
    (phase) => {
      if (runs) return;
      if (app.engine) {
        try {
          runs = prepare(app.engine);
          status.hidden = true;
          slider.disabled = false;
          full.show(runs.full, null);
          draw();
        } catch (error) {
          fail(error);
        }
      } else if (phase === "error") {
        status.textContent = "The C++ filter did not load, so there is nothing to draw here.";
      }
    },
  );

  return {
    destroy() {
      unwatch();
      resize.disconnect();
      article.remove();
      delete root.dataset.explainer;
    },
  };
}

function swatch(kind: "estimate" | "true"): SVGElement {
  const mark = svg("svg", { class: "lbias-swatch", viewBox: "0 0 28 16", width: 28, height: 16, "aria-hidden": "true" });
  if (kind === "estimate") mark.append(svg("rect", { class: "lbias-band", width: 28, height: 16 }));
  mark.append(svg("path", { class: kind === "estimate" ? "lbias-line" : "lbias-true", d: "M0 8H28" }));
  return mark;
}

// ------------------------------------------------------------- bias charts

/** Bias against time. With `onStop`, dragging sideways moves the last fix. */
function createChart(title: string, trueBias: number, onStop?: (timeS: number) => void) {
  let run: Drive | null = null;
  let stopS: number | null = null;
  let width = 0;

  const heading = el("h3", {}, title);
  const value = el("p", { class: "lbias-value" });
  const drawing = svg("svg", { height: CHART.height, role: "img", "aria-label": "Waiting for the C++ filter." });
  const plot = el("div", { class: onStop ? "lbias-plot is-draggable" : "lbias-plot" }, drawing);
  const node = el("section", { class: "lbias-chart" }, el("div", { class: "lbias-chart-head" }, heading, value), plot);

  const bottom = CHART.height - CHART.bottom;
  const toX = (t: number) => CHART.left + (t / SHOWN_S) * (width - CHART.left - CHART.right);
  const toY = (b: number) => bottom - ((b - BIAS.low) / (BIAS.high - BIAS.low)) * (bottom - CHART.top);

  const draw = () => {
    if (width <= 0) return;
    const right = width - CHART.right;
    const parts: SVGElement[] = [];
    if (run && stopS !== null) {
      parts.push(svg("rect", { class: "lbias-silent", x: toX(stopS), y: CHART.top, width: right - toX(stopS), height: bottom - CHART.top }));
    }
    for (const b of BIAS.ticks) {
      parts.push(
        svg("line", { class: "lbias-grid", x1: CHART.left, x2: right, y1: toY(b), y2: toY(b) }),
        svg("text", { x: CHART.left - 6, y: toY(b) + 4, "text-anchor": "end" }, String(b).replace("-", "\u2212")),
      );
    }
    for (let t = 0; t <= SHOWN_S; t += 10) {
      const anchor = t === 0 ? "start" : t === SHOWN_S ? "end" : "middle";
      parts.push(svg("text", { x: toX(t), y: CHART.height - 7, "text-anchor": anchor }, `${t} s`));
    }
    if (run?.biasSd) {
      const { bias, biasSd } = run;
      const upper: string[] = [];
      const middle: string[] = [];
      const lower: string[] = [];
      for (let i = 0; i <= LAST; i += DRAW_EVERY) {
        const x = toX(i * STEP_S).toFixed(1);
        upper.push(`${x} ${toY(bias[i]! + biasSd[i]!).toFixed(1)}`);
        middle.push(`${x} ${toY(bias[i]!).toFixed(1)}`);
        lower.push(`${x} ${toY(bias[i]! - biasSd[i]!).toFixed(1)}`);
      }
      parts.push(
        svg("path", { class: "lbias-band", d: `M${upper.join("L")}L${lower.reverse().join("L")}Z` }),
        svg("path", { class: "lbias-true", d: `M${CHART.left} ${toY(trueBias)}H${right}` }),
        svg("path", { class: "lbias-line", d: `M${middle.join("L")}` }),
      );
      if (stopS !== null) {
        const x = toX(stopS);
        parts.push(
          svg("line", { class: "lbias-stop", x1: x, x2: x, y1: CHART.top, y2: bottom }),
          svg("circle", { class: "lbias-knob", cx: x, cy: bottom, r: 8 }),
          svg("text", { class: "lbias-note", x: x + 8, y: CHART.top + 14 }, "No GPS"),
        );
      }
    }
    drawing.replaceChildren(...parts);
  };

  if (onStop) {
    const drag = (event: PointerEvent) => {
      const x = event.clientX - drawing.getBoundingClientRect().left;
      onStop(((x - CHART.left) / (width - CHART.left - CHART.right)) * SHOWN_S);
    };
    plot.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      plot.setPointerCapture(event.pointerId);
      drag(event);
    });
    plot.addEventListener("pointermove", (event) => {
      if (plot.hasPointerCapture(event.pointerId)) drag(event);
    });
  }

  return {
    node,
    plot,
    setTitle(text: string) {
      heading.textContent = text;
    },
    show(next: Drive, silentFromS: number | null) {
      run = next;
      stopS = silentFromS;
      const estimate = `${fixed(next.bias[LAST]!, 4).replace("-", "\u2212")} \u00b1 ${fixed(next.biasSd![LAST]!, 4)}`;
      value.replaceChildren(`At ${SHOWN_S} s: `, el("span", { class: "num" }, estimate), " rad/s");
      drawing.setAttribute(
        "aria-label",
        `${heading.textContent}. Estimated gyro bias over ${SHOWN_S} s, ending at ${estimate} rad/s. The true bias is ${trueBias} rad/s.`,
      );
      draw();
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

// ---------------------------------------------------------------- the road

interface MapData {
  truth: Truth;
  fixes: { tUs: number; x: number; y: number }[];
  dr: Drive;
  ekf: Drive;
  /** The run that strays furthest sets the frame, so the scale never jumps. */
  withGpsFor(s: number): Drive;
  gpsS: number;
  trueBias: number;
}

function createMap() {
  let data: MapData | null = null;
  let width = 0;
  let height = 0;

  const drawing = svg("svg", { role: "img", "aria-label": "Waiting for the C++ filter." });
  const plot = el("div", { class: "lbias-tarmac" }, drawing);
  const cell = () => el("td", { class: "num" }, "n/a");
  const cells = { drLeft: cell(), drMiss: cell(), ekfLeft: cell(), ekfMiss: cell() };
  const ekfName = el("span", {}, IDENTITY.ekf.name);
  const pathKey = (id: "truth" | "dr" | "ekf") =>
    svg(
      "svg",
      { class: "lbias-pathkey", viewBox: "0 0 28 12", width: 28, height: 12, "aria-hidden": "true" },
      svg("path", { d: "M1 6H27", stroke: IDENTITY[id].onPaper, "stroke-dasharray": IDENTITY[id].dash }),
    );
  const name = (id: "truth" | "dr" | "ekf", words: Node | string) => el("span", { class: "lbias-name" }, pathKey(id), words);
  const node = el(
    "section",
    { class: "lbias-road" },
    el("h3", {}, "Bias left over bends the path"),
    plot,
    el(
      "table",
      { class: "lbias-table" },
      el("caption", { class: "visually-hidden" }, `Bias left over and distance off course at ${SHOWN_S} s`),
      el(
        "thead",
        {},
        el("tr", {}, el("td", {}, name("truth", IDENTITY.truth.name)), el("th", { scope: "col" }, "Bias left over, rad/s"), el("th", { scope: "col" }, `Off course at ${SHOWN_S} s`)),
      ),
      el(
        "tbody",
        {},
        el("tr", {}, el("th", { scope: "row" }, name("dr", IDENTITY.dr.name)), cells.drLeft, cells.drMiss),
        el("tr", {}, el("th", { scope: "row" }, name("ekf", ekfName)), cells.ekfLeft, cells.ekfMiss),
      ),
    ),
  );

  const draw = () => {
    if (!data || width <= 0 || height <= 0) return;
    const { truth, dr, ekf, fixes, gpsS } = data;
    const worst = data.withGpsFor(GPS_S.min);
    // Turn the drawing so the true drive starts and ends level. This fills a
    // wide frame better and does not change any distance.
    const tilt = -Math.atan2(truth.py[LAST]! - truth.py[0]!, truth.px[LAST]! - truth.px[0]!);
    const turned = (x: number, y: number): [number, number] => [
      x * Math.cos(tilt) - y * Math.sin(tilt),
      x * Math.sin(tilt) + y * Math.cos(tilt),
    ];
    let [west, east, south, north] = [Infinity, -Infinity, Infinity, -Infinity];
    for (const path of [truth, dr, worst]) {
      for (let i = 0; i <= LAST; i += 10) {
        const [x, y] = turned(path.px[i]!, path.py[i]!);
        west = Math.min(west, x);
        east = Math.max(east, x);
        south = Math.min(south, y);
        north = Math.max(north, y);
      }
    }
    const pad = { x: 26, top: 22, bottom: 44 };
    const scale = Math.min((width - 2 * pad.x) / (east - west), (height - pad.top - pad.bottom) / (north - south));
    const offsetX = (width - (east - west) * scale) / 2;
    const offsetY = pad.top + (height - pad.top - pad.bottom - (north - south) * scale) / 2;
    const at = (worldX: number, worldY: number): [number, number] => {
      const [x, y] = turned(worldX, worldY);
      return [offsetX + (x - west) * scale, offsetY + (north - y) * scale];
    };
    const line = (path: { px: Float64Array; py: Float64Array }, from = 0) => {
      const points: string[] = [];
      for (let i = from; i <= LAST; i += 10) points.push(at(path.px[i]!, path.py[i]!).map((v) => v.toFixed(1)).join(" "));
      return `M${points.join("L")}`;
    };
    const robot = (path: { px: Float64Array; py: Float64Array; yaw: Float64Array }, kind: string) => {
      const [x, y] = at(path.px[LAST]!, path.py[LAST]!);
      const turn = (-(path.yaw[LAST]! + tilt) * 180) / Math.PI;
      return svg(
        "g",
        { class: `lbias-robot is-${kind}`, transform: `translate(${x.toFixed(1)} ${y.toFixed(1)}) rotate(${turn.toFixed(1)})` },
        svg("rect", { x: -9, y: -6, width: 18, height: 12, rx: 2.5 }),
        svg("path", { d: "M1 -3L5 0L1 3" }),
      );
    };
    const used = fixes.filter((fix) => fix.tUs < gpsS * 1e6);
    const stopIndex = Math.round(gpsS / STEP_S);
    const [stopX, stopY] = at(truth.px[stopIndex]!, truth.py[stopIndex]!);
    // Keep the label off the path: left of it going down, right going up.
    const down = truth.yaw[stopIndex]! + tilt < 0;
    const labelX = down ? Math.max(68, stopX - 6) : stopX + 6;
    const bar = 5 * scale;
    drawing.replaceChildren(
      svg("path", { class: "lbias-path is-truth", d: line(truth) }),
      ...used.map((fix) => {
        const [cx, cy] = at(fix.x, fix.y);
        return svg("circle", { class: "lbias-fix", cx: cx.toFixed(1), cy: cy.toFixed(1), r: 2 });
      }),
      svg("path", { class: "lbias-path is-dr", d: line(dr) }),
      svg("path", { class: "lbias-path is-ekf", d: line(ekf) }),
      robot(dr, "dr"),
      robot(truth, "truth"),
      robot(ekf, "ekf"),
      svg("path", { class: "lbias-mark", d: `M${stopX.toFixed(1)} ${(stopY + 9).toFixed(1)}v14` }),
      svg("text", { x: labelX, y: stopY + (down ? 32 : 28), "text-anchor": down ? "end" : "start" }, "GPS stops"),
      svg("path", { class: "lbias-mark", d: `M16 ${height - 21}v5h${bar.toFixed(1)}v-5` }),
      svg("text", { x: 24 + bar, y: height - 14 }, "5 m"),
    );
  };

  return {
    node,
    plot,
    show(next: MapData) {
      data = next;
      const { dr, ekf, trueBias, gpsS } = next;
      const left = (run: Drive) => fixed(trueBias - run.bias[LAST]!, 4).replace("-", "\u2212");
      cells.drLeft.textContent = left(dr);
      cells.ekfLeft.textContent = left(ekf);
      cells.drMiss.textContent = meters(dr.missM, 1);
      cells.ekfMiss.textContent = meters(ekf.missM, 1);
      ekfName.textContent = `${IDENTITY.ekf.name}, ${gpsS} s of GPS`;
      drawing.setAttribute(
        "aria-label",
        `Top view of the first ${SHOWN_S} s. Dead reckoning ends ${meters(dr.missM, 1)} from the true position. ` +
          `The basic EKF with ${gpsS} s of GPS ends ${meters(ekf.missM, 1)} from it.`,
      );
      draw();
    },
    resize() {
      const [w, h] = [plot.clientWidth, plot.clientHeight];
      if ((w === width && h === height) || w <= 0 || h <= 0) return;
      [width, height] = [w, h];
      drawing.setAttribute("viewBox", `0 0 ${w} ${h}`);
      draw();
    },
  };
}
