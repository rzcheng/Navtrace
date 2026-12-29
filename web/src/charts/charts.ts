import type { App, Mounted } from "../core/app.ts";
import { DURATION_S } from "../core/app.ts";
import type { AppState, MethodId, PathId } from "../core/contract.ts";
import { GPS_STATUS, METHODS } from "../core/contract.ts";
import { el, svg } from "../ui/dom.ts";
import { IDENTITY } from "../ui/identity.ts";
import type { Fault } from "../ui/timeline-model.ts";
import { faultLabel, faultName, listFaults } from "../ui/timeline-model.ts";
import type { Colors, Frame, Picture } from "./draw.ts";
import { drawBase, drawData, prepare, xAt, yAt } from "./draw.ts";
import type { ChartId, Dots, Line, Panel } from "./model.ts";
import {
  CHART_TEXT,
  buildPanels,
  currentDecision,
  decisionWord,
  flattensEkf,
  formatValue,
  gateThreshold,
  methodsFor,
  sampleIndex,
  scaleFor,
  withUnit,
} from "./model.ts";
import { spreadLabels } from "./scale.ts";
import "../styles/charts.css";

export type { ChartId } from "./model.ts";

export interface ChartOptions {
  chart: ChartId;
  /** Which methods to plot. Hidden paths are left out. Default: all. */
  methods?: readonly MethodId[];
  /** Height of the drawing in px, without title and key. Default 116. */
  height?: number;
  /** The run after the playhead: faint (default) or hidden. */
  future?: "faint" | "hidden";
  /**
   * Methods that set the y scale. Pass the same list to charts that sit side
   * by side, so equal heights mean equal values. Default: the plotted ones.
   */
  scaleWith?: readonly MethodId[];
}

// Same gutters in every chart, so stacked charts line up in time.
const LEFT = 42;
const RIGHT = 46;
const FAULT_ROW = 15;
const TIME_ROW = 19;
const MIN_PANEL = 56;
const LABEL_GAP = 13;
/** How often the numbers in the key change during playback, in ms. */
const VALUE_PERIOD_MS = 120;

interface Follower {
  line: Line;
  dot: HTMLElement;
}

/** Marks the fix decided at the playhead, on charts with one mark per fix. */
interface FixMark {
  dots: Dots;
  node: HTMLElement;
}

interface EndLabel {
  line: Line;
  node: HTMLElement;
}

interface KeyItem {
  value: HTMLElement;
  item: HTMLElement;
  read(timeS: number): { text: string; state?: string };
}

/** One row of the tooltip. */
interface Reading {
  mark: string;
  path: PathId | null;
  name: string;
  short: string;
  value: string;
}

/** The DOM of one panel. Its canvases are repainted only when data changes. */
interface PanelView {
  node: HTMLElement;
  key: HTMLElement;
  plot: HTMLElement;
  base: HTMLCanvasElement;
  past: HTMLCanvasElement;
  labels: HTMLElement;
  ends: HTMLElement;
  playhead: HTMLElement;
  crosshair: HTMLElement;
  picture: Picture | null;
  followers: Follower[];
  fixMarks: FixMark[];
  endLabels: EndLabel[];
}

let nextId = 0;

/** Mounts one live time chart that shares the app playhead. */
export function mountChart(root: HTMLElement, app: App, options: ChartOptions): Mounted {
  const { chart, methods = METHODS, height = 116, future = "faint", scaleWith = methods } = options;
  const text = CHART_TEXT[chart];
  const id = `charts-${nextId++}`;

  const title = el("p", { class: "charts-title", id: `${id}-title` }, text.title);
  const fitButton = el(
    "button",
    { class: "charts-fit", type: "button", "aria-pressed": "false", hidden: true, onclick: toggleFit },
    "Fit to EKF",
  );
  const rejectedHint = el("p", { class: "charts-hint", hidden: true }, swatch("cross", "gated"), "Rejected fix");
  const body = el("div", { class: "charts-body" });
  const message = el("p", { class: "charts-message" });
  const tip = el("div", { class: "charts-tip", hidden: true });
  const caption = el("caption", {}, text.title);
  const tableHead = el("thead");
  const tableBody = el("tbody");
  const figure = el(
    "figure",
    { class: "charts", "data-chart": chart, "aria-labelledby": `${id}-title` },
    el("div", { class: "charts-head" }, title, fitButton, rejectedHint),
    el("p", { class: "visually-hidden", id: `${id}-about` }, text.about),
    body,
    message,
    el("div", { class: "visually-hidden" }, el("table", {}, caption, tableHead, tableBody)),
  );
  root.append(figure);

  const style = getComputedStyle(figure);
  const token = (name: string) => style.getPropertyValue(name).trim();
  const colors: Colors = {
    band: token("--paper-2"),
    grid: token("--line"),
    gridStrong: token("--line-strong"),
    ink2: token("--ink-2"),
    bad: token("--bad"),
  };

  let views: PanelView[] = [];
  let keyItems: KeyItem[] = [];
  let tableNow: { cell: HTMLElement; read(timeS: number): string }[] = [];
  let faults: Fault[] = [];
  let fit = false;
  let width = 0;
  let queued = 0;
  let trailing = 0;
  let lastValuesMs = -Infinity;
  /** Time under the crosshair in seconds, and the panel that shows the tooltip. */
  let cursor: { timeS: number; view: PanelView } | null = null;

  // ----------------------------------------------------------- full repaint

  function queueRender(): void {
    if (!queued) queued = requestAnimationFrame(render);
  }

  function render(): void {
    cancelAnimationFrame(queued);
    queued = 0;
    width = body.clientWidth || figure.clientWidth;
    if (width === 0) return;
    const state = app.store.get();
    const { result } = state;
    const failed = state.phase === "error";
    const panels = result && !failed ? buildPanels(chart, result, methods, state.visible) : [];

    let note = "";
    if (failed) note = "The last run failed, so there is nothing to plot.";
    else if (!result) note = "Waiting for the first run.";
    else if (methodsFor(chart, methods).length === 0) note = text.absent;
    else if (panels.length === 0) note = "Every path on this chart is hidden.";
    message.textContent = note;
    message.hidden = note === "";
    message.style.minHeight = `${height}px`;
    body.hidden = note !== "";

    while (views.length > panels.length) {
      const view = views.pop()!;
      if (cursor?.view === view) cursor = null;
      view.node.remove();
    }
    while (views.length < panels.length) {
      const view = createView();
      views.push(view);
      body.append(view.node);
    }
    keyItems = [];
    tableNow = [];
    tableBody.replaceChildren();
    if (!result || panels.length === 0) {
      fitButton.hidden = rejectedHint.hidden = true;
      hideCursor();
      return;
    }

    const scalePanels = buildPanels(chart, result, scaleWith, state.visible);
    const basis = scalePanels.length > 0 ? scalePanels : panels;
    const canFit = flattensEkf(basis);
    fitButton.hidden = !canFit;
    fitButton.setAttribute("aria-pressed", String(fit));
    rejectedHint.hidden = !panels.some((panel) => panel.dots.some(({ gps }) => gps.status.includes(GPS_STATUS.REJECTED)));
    faults = listFaults(result.recording.spec);
    const share = Math.max(MIN_PANEL, (height - FAULT_ROW - TIME_ROW) / panels.length);
    const scale = scaleFor(chart, basis, Math.min(5, Math.max(2, Math.floor(share / 28))), fit && canFit);

    fillTableHead();
    panels.forEach((panel, i) => {
      const first = i === 0;
      const last = i === panels.length - 1;
      const top = first ? FAULT_ROW : 6;
      const frame: Frame = {
        width,
        height: Math.round(top + share + (last ? TIME_ROW : 6)),
        left: LEFT,
        right: width - RIGHT,
        top,
        bottom: Math.round(top + share),
      };
      const picture: Picture = { chart, frame, scale, panel, faults, durationS: DURATION_S, colors };
      paint(views[i]!, picture, first, last);
    });
    showFrame(state.timeS);
    showValues(state.timeS);
    showCursor();
  }

  function createView(): PanelView {
    const base = el("canvas", { class: "charts-canvas" });
    const past = el("canvas", { class: "charts-canvas" });
    const labels = el("div", { class: "charts-labels" });
    const ends = el("div", { class: "charts-ends" });
    const playhead = el("div", { class: "charts-playhead" });
    const crosshair = el("div", { class: "charts-crosshair", hidden: true });
    const plot = el(
      "div",
      {
        class: "charts-plot",
        tabindex: "0",
        role: "slider",
        "aria-valuemin": "0",
        "aria-valuemax": String(DURATION_S),
        "aria-valuenow": "0",
        "aria-describedby": `${id}-about ${id}-keys`,
      },
      base,
      // Under the data up to now, so the line hides none of it.
      playhead,
      past,
      labels,
      ends,
      crosshair,
    );
    const key = el("ul", { class: "charts-key" });
    const view: PanelView = {
      node: el("div", { class: "charts-panel" }, key, plot),
      key, plot, base, past, labels, ends, playhead, crosshair,
      picture: null, followers: [], fixMarks: [], endLabels: [],
    };
    plot.addEventListener("pointermove", (event) => {
      const timeS = timeUnder(view, event);
      if (timeS === null) {
        if (event.pointerType === "mouse") hideCursor();
      } else setCursor(view, timeS);
    });
    plot.addEventListener("pointerleave", (event) => {
      if (event.pointerType === "mouse") hideCursor();
    });
    plot.addEventListener("click", (event) => {
      const timeS = timeUnder(view, event);
      if (timeS === null) return;
      setCursor(view, timeS);
      app.seek(timeS);
    });
    plot.addEventListener("focus", () => {
      if (!cursor && plot.matches(":focus-visible")) setCursor(view, app.store.get().timeS);
    });
    plot.addEventListener("blur", () => hideCursor());
    plot.addEventListener("keydown", (event) => onKey(view, event));
    return view;
  }

  function paint(view: PanelView, picture: Picture, first: boolean, last: boolean): void {
    const { frame, scale, panel } = picture;
    view.picture = picture;
    view.plot.style.height = `${frame.height}px`;
    view.plot.setAttribute("aria-label", panel.path ? `${IDENTITY[panel.path].name}: ${text.title}` : text.title);
    const base = prepare(view.base, frame.width, frame.height);
    if (base) drawBase(base, picture, future === "faint");
    const past = prepare(view.past, frame.width, frame.height);
    if (past) drawData(past, picture);

    const labels: HTMLElement[] = scale.ticks.map(({ value, label }) =>
      place("charts-tick", label, frame.left - 6, yAt(frame, scale, value)),
    );
    if (first) labels.push(...faultLabels(frame));
    if (last) {
      const every = frame.right - frame.left < 320 ? 20 : 10;
      for (let t = 0; t <= DURATION_S; t += every) {
        const node = place("charts-time", t === DURATION_S ? `${t} s` : String(t), xAt(frame, DURATION_S, t), frame.bottom + 5);
        labels.push(node);
      }
    }
    const gate = gateThreshold(panel);
    if (gate !== null) {
      const gated = panel.dots.some((d) => d.path === "gated");
      const node = place("charts-gate", gated ? "Gate" : "Gate off", frame.right + 5, yAt(frame, scale, gate));
      node.append(el("span", {}, gate.toFixed(2)));
      labels.push(node);
    }
    view.labels.replaceChildren(...labels);

    view.followers = panel.lines
      .filter((line) => line.role === "value" && line.path !== "truth")
      .map((line) => ({ line, dot: el("span", { class: "charts-dot", style: { "--c": colorOf(line.path) } }) }));
    view.fixMarks = panel.dots.map((dots) => ({ dots, node: fixMark(dots.path) }));
    view.endLabels = panel.lines.map((line) => ({
      line,
      node: el("span", { class: "charts-end", style: { "--c": colorOf(line.path) } }, line.end),
    }));
    view.ends.replaceChildren(...view.followers.map((f) => f.dot), ...view.fixMarks.map((m) => m.node), ...view.endLabels.map((l) => l.node));
    if (future === "faint") placeEnds(view, DURATION_S);
    buildKey(view, panel);
    addTableRows(panel);
  }

  /** Names the lines at their right-hand ends, nudged apart where they meet. */
  function placeEnds(view: PanelView, timeS: number): void {
    const { picture, endLabels } = view;
    if (!picture || endLabels.length === 0) return;
    const { frame, scale } = picture;
    const at = endLabels.map(({ line }) => line.values[sampleIndex(timeS, line.values.length)]!);
    const units = at.map((value) => scale.unit(value));
    const ys = units.map((unit) => frame.bottom - Math.min(1, Math.max(0, unit)) * (frame.bottom - frame.top));
    const placed = spreadLabels(ys, LABEL_GAP, frame.top + 2, frame.bottom);
    const x = xAt(frame, DURATION_S, timeS);
    endLabels.forEach(({ node, line }, i) => {
      const off = units[i]! > 1 ? "\u2191" : units[i]! < 0 ? "\u2193" : "";
      const label = off + line.end;
      if (node.textContent !== label) node.textContent = label;
      node.style.transform = `translate(${x + 9}px, ${placed[i]!}px) translateY(-50%)`;
      // The short leader runs from the end of the line to the label.
      const rise = ys[i]! - placed[i]!;
      node.style.setProperty("--length", `${off ? 0 : Math.hypot(7, rise)}px`);
      node.style.setProperty("--turn", `${Math.atan2(-rise, 7)}rad`);
      node.style.setProperty("--rise", `${rise}px`);
    });
  }

  function faultLabels(frame: Frame): HTMLElement[] {
    const nodes: HTMLElement[] = [];
    let clear = 0;
    for (const fault of faults) {
      const name = faultName(fault);
      const half = name.length * 3.3;
      const middle = xAt(frame, DURATION_S, (fault.startUs + fault.endUs) / 2e6);
      const x = Math.min(width - half, Math.max(LEFT + half, middle));
      // A label that would sit on its neighbour is left to the tooltip.
      if (x - half < clear) continue;
      clear = x + half + 4;
      nodes.push(place("charts-fault", name, x, 0));
    }
    return nodes;
  }

  // -------------------------------------------------------------------- key

  function buildKey(view: PanelView, panel: Panel): void {
    const items: Node[] = [];
    if (panel.path) {
      const { name, short } = IDENTITY[panel.path];
      items.push(
        el(
          "li",
          { class: "charts-owner" },
          el("span", { class: "charts-name" }, name),
          el("span", { class: "charts-short", "aria-hidden": "true" }, short),
        ),
      );
    }
    const add = (mark: string, path: PathId | null, name: string, short: string, chars: number, read: KeyItem["read"]) => {
      // Room for the longest reading, so the key does not reflow in playback.
      // Its decimal point is about half as wide as a digit.
      const value = el("span", { class: "charts-value", style: { "min-width": `${Math.max(0, chars - 0.5)}ch` } });
      const item = el(
        "li",
        {},
        swatch(mark, path),
        el("span", { class: "charts-name" }, name),
        el("span", { class: "charts-short", "aria-hidden": "true" }, short),
        value,
      );
      items.push(item);
      keyItems.push({ value, item, read });
    };
    // Reads best with the error first, although the claim is painted first.
    for (const line of [...panel.lines].sort((a, b) => Number(a.role === "claim") - Number(b.role === "claim"))) {
      add(line.role === "claim" ? "claim" : "line", line.path, line.name, line.short, inKey(largestSize(line)).length, (timeS) => ({
        text: inKey(lineValue(line, timeS)),
      }));
    }
    if (panel.outside) {
      const { outside } = panel;
      // Only there while it is true: a red word in step with the red strip.
      add("outside", null, "Truth outside ellipse", "Outside", 0, (timeS) => ({
        text: "",
        state: outside[sampleIndex(timeS, outside.length)] === 1 ? "outside" : "inside",
      }));
    }
    for (const dots of panel.dots) {
      add(dots.path === "ekf" ? "dot" : "ring", dots.path, dots.name, dots.short, dots.path === "ekf" ? 6 : 14, (timeS) => {
        const at = currentDecision(dots.gps, timeS);
        if (at < 0) return { text: "no fix", state: "none" };
        // Only the gated filter can say no, so only it needs the word.
        const now = dots.path === "ekf" ? formatValue(chart, dots.gps.nis[at]!) : decisionText(dots, at);
        return { text: now, state: decisionWord(dots.gps, at) };
      });
    }
    view.key.replaceChildren(...items);
  }

  // The title already gives the unit, and the key has to fit on one line.
  const inKey = (value: number) => (CHART_TEXT[chart].unit === "\u00b0" ? withUnit(chart, value) : formatValue(chart, value));
  const decisionText = ({ gps }: Dots, at: number) => `${formatValue(chart, gps.nis[at]!)}, ${decisionWord(gps, at)}`;

  // ------------------------------------------------------------ every frame

  function showFrame(timeS: number): void {
    for (const view of views) {
      const { picture } = view;
      if (!picture) continue;
      const { frame, scale } = picture;
      const x = xAt(frame, DURATION_S, timeS);
      view.playhead.style.transform = `translateX(${x}px)`;
      // The strong copy shows up to the playhead; the faint one lies below it.
      view.past.style.clipPath = `inset(0 ${Math.max(0, frame.width - x)}px 0 0)`;
      for (const { line, dot } of view.followers) {
        const unit = scale.unit(lineValue(line, timeS));
        const inside = unit >= 0 && unit <= 1;
        dot.style.visibility = inside ? "" : "hidden";
        if (inside) dot.style.transform = `translate(${x}px, ${frame.bottom - unit * (frame.bottom - frame.top)}px)`;
      }
      for (const { dots, node } of view.fixMarks) {
        const at = currentDecision(dots.gps, timeS);
        node.style.visibility = at < 0 ? "hidden" : "";
        if (at < 0) continue;
        // At the time of the fix, which can be up to 0.2 s before the playhead.
        const fixX = xAt(frame, DURATION_S, dots.gps.tUs[at]! / 1e6);
        node.style.transform = `translate(${fixX}px, ${yAt(frame, scale, dots.gps.nis[at]!)}px)`;
        const word = decisionWord(dots.gps, at);
        if (node.dataset.state !== word) node.dataset.state = word;
      }
      if (future === "hidden") placeEnds(view, timeS);
    }
  }

  /** Numbers change a few times a second, so they can be read during playback. */
  function showValues(timeS: number): void {
    lastValuesMs = performance.now();
    clearTimeout(trailing);
    trailing = 0;
    for (const { value, item, read } of keyItems) {
      const { text: now, state } = read(timeS);
      if (value.textContent !== now) value.textContent = now;
      if (item.dataset.state !== state && state) item.dataset.state = state;
    }
    for (const { cell, read } of tableNow) {
      const now = read(timeS);
      if (cell.textContent !== now) cell.textContent = now;
    }
    if (!cursor) for (const view of views) describe(view, timeS);
  }

  function throttleValues(): void {
    const wait = lastValuesMs + VALUE_PERIOD_MS - performance.now();
    if (wait <= 0) showValues(app.store.get().timeS);
    else if (!trailing) trailing = window.setTimeout(() => showValues(app.store.get().timeS), wait);
  }

  // -------------------------------------------------- crosshair and tooltip

  function timeUnder(view: PanelView, event: MouseEvent): number | null {
    if (!view.picture) return null;
    const { left, right } = view.picture.frame;
    const x = event.clientX - view.plot.getBoundingClientRect().left;
    if (x < left - 12 || x > right + 12) return null;
    return ((x - left) / (right - left)) * DURATION_S;
  }

  function setCursor(view: PanelView, timeS: number): void {
    // Snap to what exists: 100 Hz samples, or 5 Hz GPS fixes.
    const perSecond = chart === "nis" ? 5 : 100;
    const snapped = Math.round(Math.min(DURATION_S, Math.max(0, timeS)) * perSecond) / perSecond;
    cursor = { timeS: snapped, view };
    showCursor();
  }

  function showCursor(): void {
    if (!cursor?.view.picture) return;
    const { timeS, view } = cursor;
    const { frame, panel } = view.picture!;
    const x = xAt(frame, DURATION_S, timeS);
    for (const other of views) {
      other.crosshair.hidden = false;
      other.crosshair.style.transform = `translateX(${x}px)`;
    }
    const narrow = frame.width < 460;
    const rows = readings(panel, timeS).map(({ mark, path, name, short, value }) =>
      el("div", { class: "charts-tip-row" }, swatch(mark, path), el("b", {}, value), el("span", {}, narrow ? short : name)),
    );
    const during = faults.filter((f) => timeS * 1e6 >= f.startUs && timeS * 1e6 < f.endUs);
    tip.replaceChildren(
      el("div", { class: "charts-tip-time" }, `${timeS.toFixed(2)} s`, ...during.map((f) => el("span", {}, faultLabel(f)))),
      ...rows,
    );
    if (tip.parentElement !== view.plot) view.plot.append(tip);
    tip.hidden = false;
    // On the side with more room, kept inside the chart.
    const size = tip.offsetWidth;
    const wanted = x < frame.width / 2 ? x + 10 : x - size - 10;
    tip.style.transform = `translate(${Math.max(0, Math.min(frame.width - size, wanted))}px, ${frame.top + 2}px)`;
    describe(view, timeS);
  }

  function hideCursor(): void {
    tip.hidden = true;
    for (const view of views) view.crosshair.hidden = true;
    if (!cursor) return;
    const { view } = cursor;
    cursor = null;
    describe(view, app.store.get().timeS);
  }

  function describe(view: PanelView, timeS: number): void {
    if (!view.picture) return;
    const parts = readings(view.picture.panel, timeS).map(({ name, value }) => `${name} ${value}`);
    view.plot.setAttribute("aria-valuenow", timeS.toFixed(2));
    view.plot.setAttribute("aria-valuetext", `${timeS.toFixed(2)} s. ${parts.join(", ")}`);
  }

  function readings(panel: Panel, timeS: number): Reading[] {
    const rows: Reading[] = panel.lines.map((line) => ({
      mark: line.role === "claim" ? "claim" : "line",
      path: line.path,
      name: line.name,
      short: line.short,
      value: withUnit(chart, lineValue(line, timeS)),
    }));
    if (panel.path) rows.reverse();
    if (panel.outside) {
      const out = panel.outside[sampleIndex(timeS, panel.outside.length)] === 1;
      rows.push({
        mark: out ? "outside" : "none",
        path: null,
        name: "True position",
        short: "Truth",
        value: out ? "Outside ellipse" : "Inside ellipse",
      });
    }
    for (const dots of panel.dots) {
      const at = currentDecision(dots.gps, timeS);
      const rejected = at >= 0 && dots.gps.status[at] === GPS_STATUS.REJECTED;
      rows.push({
        mark: rejected ? "cross" : dots.path === "ekf" ? "dot" : "ring",
        path: dots.path,
        name: dots.name,
        short: dots.short,
        value: at < 0 ? "No fix" : decisionText(dots, at),
      });
    }
    return rows;
  }

  function onKey(view: PanelView, event: KeyboardEvent): void {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const now = cursor?.timeS ?? app.store.get().timeS;
    const step = event.shiftKey ? 1 : 0.2;
    const moves: Record<string, number> = {
      ArrowLeft: now - step,
      ArrowDown: now - step,
      ArrowRight: now + step,
      ArrowUp: now + step,
      PageDown: now - 5,
      PageUp: now + 5,
      Home: 0,
      End: DURATION_S,
    };
    if (event.key in moves) setCursor(view, moves[event.key]!);
    else if (event.key === "Enter" || event.key === " ") app.seek(now);
    else if (event.key === "Escape" && cursor) hideCursor();
    else return;
    // Handled here, so page-wide playback keys do not act on it as well.
    event.preventDefault();
    event.stopPropagation();
  }

  // ----------------------------------------------------------- hidden table

  function fillTableHead(): void {
    const heads = chart === "nis"
      ? ["Filter", "At the playhead", "Largest", "Accepted", "Rejected"]
      : ["Line", "At the playhead", "Largest size", `At ${DURATION_S} s`];
    tableHead.replaceChildren(el("tr", {}, ...heads.map((name) => el("th", { scope: "col" }, name))));
  }

  function addTableRows(panel: Panel): void {
    const add = (name: string, read: (timeS: number) => string, ...rest: string[]) => {
      const cell = el("td");
      tableBody.append(el("tr", {}, el("th", { scope: "row" }, name), cell, ...rest.map((value) => el("td", {}, value))));
      tableNow.push({ cell, read });
    };
    const owner = panel.path ? `${IDENTITY[panel.path].name}: ` : "";
    for (const line of panel.lines) {
      const { values } = line;
      add(
        owner + line.name,
        (timeS) => withUnit(chart, lineValue(line, timeS)),
        withUnit(chart, largestSize(line)),
        withUnit(chart, values[values.length - 1]!),
      );
    }
    for (const dots of panel.dots) {
      const { nis, status, count } = dots.gps;
      let largest = 0;
      const counts = { accepted: 0, rejected: 0 };
      for (let i = 0; i < count; i++) {
        largest = Math.max(largest, nis[i]!);
        counts[status[i] === GPS_STATUS.REJECTED ? "rejected" : "accepted"]++;
      }
      const now = (timeS: number) => {
        const at = currentDecision(dots.gps, timeS);
        return at < 0 ? "no fix" : decisionText(dots, at);
      };
      add(dots.name, now, formatValue(chart, largest), String(counts.accepted), String(counts.rejected));
    }
  }

  function toggleFit(): void {
    fit = !fit;
    render();
  }

  // ----------------------------------------------------------------- wiring

  figure.append(
    el("p", { class: "visually-hidden", id: `${id}-keys` }, "Arrow keys read values along the run. Enter moves the playhead there."),
  );
  const observer = new ResizeObserver(() => {
    if ((body.clientWidth || figure.clientWidth) !== width) queueRender();
  });
  observer.observe(figure);
  // Moving to a screen with another pixel density needs sharper canvases.
  let density: MediaQueryList | null = null;
  const onDensity = () => {
    density?.removeEventListener("change", onDensity);
    density = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    density.addEventListener("change", onDensity);
    if (width > 0) queueRender();
  };
  onDensity();
  const stop = app.store.subscribe((state: AppState, previous: AppState) => {
    if (state.result !== previous.result || state.visible !== previous.visible || (state.phase === "error") !== (previous.phase === "error")) {
      queueRender();
    }
    if (state.timeS !== previous.timeS && !queued) {
      showFrame(state.timeS);
      if (state.playing) throttleValues();
      else showValues(state.timeS);
    }
  });
  render();

  return {
    destroy() {
      stop();
      observer.disconnect();
      density?.removeEventListener("change", onDensity);
      cancelAnimationFrame(queued);
      clearTimeout(trailing);
      figure.remove();
    },
  };
}

const colorOf = (path: PathId) => IDENTITY[path].onPaper;

const lineValue = (line: Line, timeS: number) => line.values[sampleIndex(timeS, line.values.length)]!;

/** The value furthest from zero in the whole run, without its sign. */
function largestSize({ values }: Line): number {
  let largest = 0;
  for (let i = 0; i < values.length; i++) largest = Math.max(largest, Math.abs(values[i]!));
  return largest;
}

/** Absolutely placed text. Each class decides how it hangs on its point. */
function place(className: string, label: string, x: number, y: number): HTMLElement {
  return el("span", { class: className, style: { left: `${x}px`, top: `${y}px` } }, label);
}

/** The mark of one fix, drawn larger and with a white edge. A cross if rejected. */
function fixMark(path: Dots["path"]): HTMLElement {
  const picture = svg(
    "svg",
    { viewBox: "-8 -8 16 16", width: 16, height: 16, "aria-hidden": "true" },
    svg("circle", { class: "charts-fix-edge", r: 5.5 }),
    svg("circle", { class: "charts-fix-ink", r: 3.5 }),
    svg("path", { class: "charts-fix-edge", d: "M-4-4 4 4M-4 4 4-4" }),
    svg("path", { class: "charts-fix-ink", d: "M-4-4 4 4M-4 4 4-4" }),
  );
  return el("span", { class: "charts-fix", "data-path": path, style: { "--c": colorOf(path) } }, picture as unknown as Node);
}

/** Small drawn sample of a line or mark, for the key and the tooltip. */
function swatch(mark: string, path: PathId | null): HTMLElement {
  const props = { class: "charts-swatch", "data-mark": mark, "data-path": path, "aria-hidden": "true" };
  return el("span", path ? { ...props, style: { "--c": colorOf(path) } } : props);
}
