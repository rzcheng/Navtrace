import "../styles/evidence.css";
import type { App, Mounted } from "../core/app.ts";
import { NOTICES } from "../core/config.ts";
import type { ViewId } from "../core/contract.ts";
import {
  FOLLOW_UP,
  LONG_FACTS,
  LONG_NEES,
  M2_FACTS,
  M2_FAILURE,
  M2_GATE,
  M2_RMSE,
  M3_FACTS,
  M3_STRESS,
  SHIFTS,
  docUrl,
  shown,
} from "../data/published.ts";
import type { DocName, FaultPattern, NeesPoint, Published, PublishedCount, PublishedRange } from "../data/published.ts";
import { el, svg } from "../ui/dom.ts";
import { IDENTITY } from "../ui/identity.ts";

type Method = "dr" | "ekf" | "gated";

// ------------------------------------------------------------ small pieces

const docLink = (doc: DocName) =>
  el("a", { class: "evidence-doc", href: docUrl(doc), target: "_blank", rel: "noopener" }, `docs/${doc}`);

const studyTag = () => el("span", { class: "tag-study" }, "Published study");

/** The provenance line. One per section covers every number in it. */
const source = (...docs: DocName[]) => el("p", { class: "evidence-source small" }, studyTag(), ...docs.map(docLink));

const rangeText = (r: PublishedRange) => `${shown(r.median)} [${shown(r.low)}, ${shown(r.high)}]`;
/** For table cells, where a phone puts the range under the median. */
const rangeCell = (r: PublishedRange) => [
  `${shown(r.median)} `,
  el("span", { class: "evidence-cell-range" }, `[${shown(r.low)}, ${shown(r.high)}]`),
];
const countText = (c: PublishedCount) => `${shown(c.count)} of ${shown(c.total)}`;

/** A shift such as "(6,-4)", set with a space and a real minus sign. */
const pointText = (point: string) => point.replace(",", ",\u00a0").replaceAll("-", "\u2212");

const drawer = (summary: string, ...body: Node[]) =>
  el("details", { class: "evidence-details" }, el("summary", { class: "small" }, summary), ...body);

interface FigureOptions {
  title: string;
  /** Leaves the title to screen readers, for the first chart under a heading. */
  plain?: boolean;
  body: Node[];
  note?: string;
  table?: HTMLTableElement;
  /** One line above the table, for a value that every row shares. */
  tableNote?: string;
}

function figure({ title, plain, body, note, table, tableNote }: FigureOptions): HTMLElement {
  return el(
    "figure",
    { class: `evidence-figure${plain ? " evidence-figure-plain" : ""}` },
    el("figcaption", { class: plain ? "visually-hidden" : undefined }, plain ? title : el("h3", {}, title)),
    ...body,
    note ? el("p", { class: "small muted" }, note) : null,
    table
      ? drawer("Numbers as a table", ...(tableNote ? [el("p", { class: "small" }, tableNote)] : []), scroller(title, table))
      : null,
  );
}

/** Wide tables scroll inside their own box, which keyboards can reach. */
const scroller = (label: string, table: HTMLTableElement) =>
  el("div", { class: "scroll-x", tabindex: "0", role: "region", "aria-label": `Table: ${label}` }, table);

type Cell = string | (string | Node)[];

function table(caption: string, head: string[], rows: [string, ...Cell[]][]): HTMLTableElement {
  return el(
    "table",
    { class: "evidence-table" },
    el("caption", { class: "visually-hidden" }, caption),
    el("thead", {}, el("tr", {}, ...head.map((text) => el("th", { scope: "col" }, text)))),
    el(
      "tbody",
      {},
      ...rows.map(([first, ...cells]) =>
        el("tr", {}, el("th", { scope: "row" }, first), ...cells.map((cell) => el("td", {}, ...[cell].flat()))),
      ),
    ),
  );
}

/**
 * One tab stop per chart. Arrow keys, hover or tap pick a mark and the line
 * under the chart spells out its values.
 */
function pickable(list: HTMLElement, options: { node: HTMLElement; text: string }[]): HTMLElement {
  // Starts on the first values, so it never stands empty.
  const readout = el("p", { class: "evidence-readout small", "aria-live": "polite" }, options[0]?.text ?? "");
  const id = `evidence-${Math.random().toString(36).slice(2, 8)}`;
  let current = -1;
  const pick = (index: number) => {
    if (index === current) return;
    options[current]?.node.setAttribute("aria-selected", "false");
    current = index;
    const option = options[index];
    option.node.setAttribute("aria-selected", "true");
    list.setAttribute("aria-activedescendant", option.node.id);
    readout.textContent = option.text;
  };
  options.forEach(({ node, text }, i) => {
    node.id = `${id}-${i}`;
    node.setAttribute("role", "option");
    node.setAttribute("aria-selected", "false");
    // Screen readers get the full sentence; the drawn parts repeat it.
    for (const part of node.children) part.setAttribute("aria-hidden", "true");
    node.append(el("span", { class: "visually-hidden" }, text));
    node.addEventListener("pointerenter", () => pick(i));
    node.addEventListener("click", () => pick(i));
  });
  list.setAttribute("role", "listbox");
  list.tabIndex = 0;
  list.addEventListener("focus", () => {
    if (current < 0 && list.matches(":focus-visible")) pick(0);
  });
  list.addEventListener("keydown", (event) => {
    const last = options.length - 1;
    let next: number;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") next = Math.min(last, current + 1);
    else if (event.key === "ArrowUp" || event.key === "ArrowLeft") next = Math.max(0, current - 1);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = last;
    else return;
    event.preventDefault();
    pick(next);
  });
  return readout;
}

// -------------------------------------------------------------- range chart

/** Both error charts share this axis, so they can be read against each other. */
const RMSE_AXIS = { low: 0.1, high: 30, ticks: [0.1, 0.3, 1, 3, 10, 30] };
const rmseX = (value: number) =>
  `${((100 * Math.log(value / RMSE_AXIS.low)) / Math.log(RMSE_AXIS.high / RMSE_AXIS.low)).toFixed(3)}%`;

interface RangeRow {
  method: Method;
  range: PublishedRange;
  /** Settled runs, for charts that show that column. */
  settled?: Published | null;
}
interface RangeGroup {
  label: string;
  about: string;
  pattern: FaultPattern;
  rows: RangeRow[];
}

/** A result shared by every group, drawn once as a line through them all. */
interface RangeReference {
  label: string;
  range: PublishedRange;
}

const rangeWords = (r: PublishedRange) =>
  `median ${shown(r.median)}\u00a0m, lowest ${shown(r.low)}\u00a0m, highest ${shown(r.high)}\u00a0m.`;

const RUN_S = 60;

/** GPS over the 60 s run: a line while it is good, raised while it is shifted, hatched while it is off. */
function patternGlyph({ gps, stillS }: FaultPattern): HTMLElement {
  const part = (kind: string, from: number, to: number) =>
    el("i", {
      class: `evidence-gps-${kind}`,
      style: { left: `${((100 * from) / RUN_S).toFixed(3)}%`, width: `${((100 * (to - from)) / RUN_S).toFixed(3)}%` },
    });
  const parts: Node[] = [];
  let at = 0;
  for (const { kind, fromS, toS } of gps) {
    if (fromS > at) parts.push(part("good", at, fromS));
    parts.push(part(kind, fromS, toS));
    at = toS;
  }
  if (at < RUN_S) parts.push(part("good", at, RUN_S));
  if (stillS) parts.push(part("still", ...stillS));
  return el("span", { class: "evidence-gps" }, ...parts);
}

/** The seconds at which GPS changes, set under the glyph. A close pair leans apart. */
function patternTimes({ gps }: FaultPattern): HTMLElement {
  // A spike is a single fix, so its start is its time.
  const times = [...new Set(gps.flatMap(({ fromS, toS }) => (toS - fromS < 1 ? [fromS] : [fromS, toS])))];
  const lean = (i: number) =>
    times[i + 1]! - times[i]! < 8 ? " evidence-time-before" : times[i]! - times[i - 1]! < 8 ? " evidence-time-after" : "";
  return el(
    "span",
    { class: "evidence-times small" },
    ...times.map((time, i) =>
      el(
        "span",
        { class: `evidence-time${lean(i)}`, style: { left: `${((100 * time) / RUN_S).toFixed(3)}%` } },
        i === times.length - 1 ? `${time}\u00a0s` : String(time),
      ),
    ),
  );
}

function rangeKey(runs: string, still: boolean): Node {
  const gps = (kind: string, name: string) =>
    el("li", {}, el("span", { class: "evidence-gps evidence-gps-key" }, el("i", { class: `evidence-gps-${kind}` })), name);
  return el(
    "ul",
    { class: "evidence-key small" },
    gps("good", "GPS good"),
    gps("off", "GPS off"),
    gps("shifted", "GPS shifted"),
    still ? gps("still", "Robot stands still") : null,
    el(
      "li",
      {},
      el("span", { class: "evidence-key-range" }, el("i", { class: "evidence-span" }), el("i", { class: "evidence-mark evidence-mark-ekf" })),
      `Median, lowest and highest of ${runs} seeds, not a confidence interval`,
    ),
  );
}

interface RangeOptions {
  label: string;
  axis: string;
  groups: RangeGroup[];
  outOf?: Published;
  reference?: RangeReference;
}

function rangeChart({ label, axis, groups, outOf, reference }: RangeOptions): Node[] {
  const options: { node: HTMLElement; text: string }[] = [];
  const list = el("div", { class: `evidence-range${outOf ? " evidence-range-settled" : ""}`, "aria-label": label });
  const grid = () =>
    RMSE_AXIS.ticks.map((tick) => el("i", { class: "evidence-grid", style: { left: rmseX(tick) } }));

  list.append(
    el(
      "div",
      { class: "evidence-range-head evidence-row small", "aria-hidden": "true" },
      el("span", {}),
      el("span", { class: "evidence-axis-title" }, axis),
      el("span", { class: "evidence-median" }, "Median"),
      el("span", { class: "evidence-extent" }, "Lowest to highest"),
      outOf ? el("span", { class: "evidence-settled" }, "Settled") : null,
    ),
  );
  /** Repeated above and below, so the scale is near every row on a phone. */
  const ticks = (place: string) =>
    el(
      "div",
      { class: `evidence-row evidence-ticks evidence-ticks-${place} small`, "aria-hidden": "true" },
      el("span", {}, el("span", { class: "evidence-clock" }, el("span", {}, "0"), el("span", {}, `${RUN_S}\u00a0s`))),
      el(
        "span",
        { class: "evidence-plot" },
        ...RMSE_AXIS.ticks.map((tick) => el("span", { style: { left: rmseX(tick) } }, String(tick))),
      ),
    );
  const body = el("div", { class: "evidence-range-body", role: "presentation" });
  list.append(body);

  if (reference) {
    const at = rmseX(reference.range.median.value);
    const row = el(
      "div",
      { class: "evidence-row evidence-option evidence-reference" },
      el("span", {}),
      el(
        "span",
        { class: "evidence-plot" },
        el(
          "span",
          { class: "evidence-reference-label small", style: { right: `calc(100% - ${at})` } },
          el("b", {}, `${reference.label} ${shown(reference.range.median)}\u00a0m`),
          " in every case",
        ),
      ),
    );
    options.push({ node: row, text: `${reference.label}, the same in every case: ${rangeWords(reference.range)}` });
    // The line has the columns of a row, so it lands on the same scale.
    const line = el(
      "div",
      { class: "evidence-row evidence-reference-line", "aria-hidden": "true" },
      el("span", {}),
      el("span", { class: "evidence-plot" }, el("i", { style: { left: at } })),
    );
    body.append(line, row);
  }
  body.append(ticks("top"));

  for (const group of groups) {
    const rows = group.rows.map(({ method, range, settled }) => {
      const settledText = settled === undefined || !outOf ? null : settled ? `${shown(settled)} of ${shown(outOf)}` : "n/a";
      const node = el(
        "div",
        { class: "evidence-row evidence-option" },
        el("span", { class: "evidence-method" }, IDENTITY[method].name),
        el(
          "span",
          { class: `evidence-plot evidence-${method}` },
          ...grid(),
          el("i", {
            class: "evidence-span",
            style: { left: rmseX(range.low.value), right: `calc(100% - ${rmseX(range.high.value)})` },
          }),
          el("i", { class: `evidence-mark evidence-mark-${method}`, style: { left: rmseX(range.median.value) } }),
        ),
        el("span", { class: "evidence-median" }, shown(range.median)),
        el("span", { class: "evidence-extent" }, `${shown(range.low)} to ${shown(range.high)}`),
        settledText === null ? null : el("span", { class: "evidence-settled" }, settledText),
      );
      const settledNote = settledText && settled ? ` ${settledText} runs settled.` : "";
      options.push({
        node,
        text: `${group.label}, ${IDENTITY[method].name}: ${rangeWords(range)}${settledNote}`,
      });
      return node;
    });
    body.append(
      el(
        "div",
        { class: "evidence-group", role: "group", "aria-label": `${group.label}. ${group.about}` },
        el(
          "div",
          { class: "evidence-case", "aria-hidden": "true" },
          el("b", {}, group.label),
          el("span", {}, patternGlyph(group.pattern), group.pattern.gps.length ? patternTimes(group.pattern) : null),
        ),
        el("div", { class: "evidence-rows", role: "presentation" }, ...rows),
      ),
    );
  }

  body.append(ticks("bottom"));
  return [list, pickable(list, options)];
}

// -------------------------------------------------------------- gate counts

function gateChart(): Node {
  const bar = (name: string, c: PublishedCount | null) =>
    el(
      "div",
      { class: "evidence-share" },
      el("span", { class: "evidence-share-name small muted" }, name),
      c
        ? el(
            "span",
            { class: "evidence-bar", "aria-hidden": "true" },
            el("i", { style: { width: `${((100 * c.count.value) / c.total.value).toFixed(3)}%` } }),
          )
        : null,
      c ? el("span", { class: "evidence-num" }, countText(c)) : el("span", { class: "muted" }, "None injected"),
    );
  return el(
    "div",
    { class: "evidence-gate" },
    el(
      "div",
      { class: "evidence-gate-row evidence-gate-head", "aria-hidden": "true" },
      el("span", {}),
      el("b", {}, "Faulty fixes"),
      el("b", {}, "Good fixes"),
    ),
    ...M2_GATE.map((row) =>
      el(
        "div",
        { class: "evidence-gate-row" },
        el("b", {}, row.label),
        bar("Faulty", row.injected),
        bar("Good", row.clean),
      ),
    ),
  );
}

// --------------------------------------------------------------- NEES chart

const NEES_Y_MAX = 25;
const NEES_X_MAX = 32;

function pointName(p: NeesPoint): string {
  const at = `${shown(p.timeS)}\u00a0s`;
  if (p.case === "both") return `${at}, before the outage`;
  if (p.case === "nominal") return `${at}, same seeds with GPS on`;
  if (p.phase === "before GPS") return `${at}, just before GPS returns`;
  return p.timeS.value === 22 ? `${at}, just after the first returning fix` : at;
}

function neesChart(): Node[] {
  const x = (t: number) => `${((100 * t) / NEES_X_MAX).toFixed(3)}%`;
  const y = (v: number) => `${(100 - (100 * v) / NEES_Y_MAX).toFixed(3)}%`;
  const path = LONG_NEES.filter((p) => p.case !== "nominal")
    .map((p) => `${(100 * p.timeS.value) / NEES_X_MAX},${100 - (100 * p.positionNees.value) / NEES_Y_MAX}`)
    .join(" ");
  const { neesLow, neesHigh } = LONG_FACTS;
  const from = LONG_FACTS.outageFromS.value;

  const points = LONG_NEES.map((p) => {
    const node = el(
      "div",
      {
        class: `evidence-point evidence-point-${p.case} ${p.case === "dropout" && p.timeS.value >= 22 ? "evidence-point-side" : ""}`,
        style: { left: x(p.timeS.value), top: y(p.positionNees.value) },
      },
      el("i", {}),
      el("span", { class: "small" }, shown(p.positionNees)),
    );
    const text = `${pointName(p)}: mean position NEES ${shown(p.positionNees)}. True position inside the ellipse in ${countText(p.inside)} runs.`;
    return { node, text };
  });

  const plot = el(
    "div",
    { class: "evidence-nees", "aria-label": "Mean position NEES of the basic EKF over time" },
    el("div", { class: "evidence-nees-off", "aria-hidden": "true", style: { left: x(from), width: x(LONG_FACTS.outageToS.value - from) } }, el("span", { class: "small" }, "GPS off")),
    el("div", {
      class: "evidence-nees-band",
      "aria-hidden": "true",
      style: { top: y(neesHigh.value), height: `${((100 * (neesHigh.value - neesLow.value)) / NEES_Y_MAX).toFixed(3)}%` },
    }),
    ...[0, 5, 10, 15, 20, 25].map((v) =>
      el("div", { class: "evidence-nees-y small", "aria-hidden": "true", style: { top: y(v) } }, el("span", {}, String(v))),
    ),
    ...[0, 10, 20, 30].map((t) =>
      el("span", { class: "evidence-nees-x small", "aria-hidden": "true", style: { left: x(t) } }, `${t}\u00a0s`),
    ),
    svg(
      "svg",
      { class: "evidence-nees-line", viewBox: "0 0 100 100", preserveAspectRatio: "none", "aria-hidden": "true" },
      svg("polyline", { points: path, "vector-effect": "non-scaling-stroke" }),
    ),
    ...points.map((p) => p.node),
  );
  const key = el(
    "ul",
    { class: "evidence-key small" },
    el("li", {}, el("i", { class: "evidence-key-dot" }), "GPS lost, then returned"),
    el("li", {}, el("i", { class: "evidence-key-dot evidence-key-open" }), "Same seeds with GPS on"),
    el("li", {}, el("i", { class: "evidence-key-band" }), `Approximate ${shown(LONG_FACTS.neesLevel)}% range if the reported uncertainty were right, ${shown(neesLow)} to ${shown(neesHigh)}`),
  );
  const readout = pickable(plot, points);
  // Every point is labeled in the drawing, so the sentence is only spoken.
  readout.classList.add("visually-hidden");
  return [key, plot, readout];
}

// ------------------------------------------------------------- unit counts

/** One mark per run: solid when it met the test, open when it did not. */
function units(rows: { label: string; method: Method; count: PublishedCount }[], met: string, missed: string): Node[] {
  return [
    el(
      "ul",
      { class: "evidence-key small" },
      el("li", {}, el("i", { class: "evidence-unit" }), met),
      el("li", {}, el("i", { class: "evidence-unit evidence-unit-open" }), missed),
    ),
    el(
      "div",
      { class: "evidence-units" },
      ...rows.map(({ label, method, count }) =>
        el(
          "div",
          { class: `evidence-units-row evidence-${method}` },
          el("span", { class: "evidence-units-name" }, label),
          el(
            "span",
            { class: "evidence-units-marks", "aria-hidden": "true" },
            ...Array.from({ length: count.total.value }, (_, i) =>
              el("i", { class: `evidence-unit${i < count.count.value ? "" : " evidence-unit-open"}` }),
            ),
          ),
          el("span", { class: "evidence-num" }, countText(count)),
        ),
      ),
    ),
  ];
}

// ---------------------------------------------------------------- sections

interface Section {
  title: string;
  nav: string;
  /** Reports behind every number in the section. */
  docs?: DocName[];
  body: Node[];
}

const lead = (text: string) => el("p", { class: "evidence-lead" }, text);

function m2Section(open: (view: ViewId) => void): Section {
  const f = M2_FACTS;
  const methods = ["ekf", "gated"] as const;
  // Dead reckoning never reads GPS, so all five cases print the same result.
  const deadReckoning = M2_RMSE[0]!.dr;
  return {
    title: "GPS faults",
    nav: "GPS faults (M2)",
    docs: ["m2_results.md"],
    body: [
      lead(
        "On all three seeds the gate lowered the error for spikes and a sustained offset, and raised it when GPS was lost early and came back shifted.",
      ),
      figure({
        title: "Position error in each case",
        plain: true,
        body: [
          rangeKey(String(M2_FAILURE.length), false),
          ...rangeChart({
            label: "Position RMSE by GPS case and method",
            axis: "Position RMSE (typical error over a run), meters, log scale",
            groups: M2_RMSE.map((row) => ({
              label: row.label,
              about: row.about,
              pattern: row.pattern,
              rows: methods.map((method) => ({ method, range: row[method] })),
            })),
            reference: { label: IDENTITY.dr.name, range: deadReckoning },
          }),
        ],
        note: `Shifted fixes are off by ${pointText(SHIFTS.offset.points[0])}\u00a0m, the three spikes by ${SHIFTS.spikes.points.slice(0, 2).map(pointText).join(", ")} and ${pointText(SHIFTS.spikes.points[2])}\u00a0m.`,
        tableNote: `Meters, median [lowest, highest]. Dead reckoning: ${rangeText(deadReckoning)} in every case.`,
        table: table(
          "Whole-run position RMSE in meters, median [lowest, highest] of three seeds",
          ["Case", "Basic EKF", "Gated EKF"],
          M2_RMSE.map((r) => [r.label, rangeCell(r.ekf), rangeCell(r.gated)]),
        ),
      }),
      figure({
        title: "GPS fixes the gate rejected",
        body: [gateChart()],
        note: "Three seeds pooled. Counts for these faults, not a detection rate.",
      }),
      figure({
        title: "Early dropout, offset return, seed by seed",
        body: [
          scroller(
            "Early dropout, offset return, seed by seed",
            table(
              "Early dropout with offset return, by seed",
              [
                "Seed",
                `Shifted fixes accepted, of ${shown(f.offsetFixes)}`,
                "NIS of the first good fix",
                "Final error, gated EKF",
                "Final error, basic EKF",
              ],
              M2_FAILURE.map((r) => [
                shown(r.seed),
                shown(r.offsetAccepted),
                shown(r.nisAtReturn),
                `${shown(r.gatedFinal)}\u00a0m`,
                `${shown(r.ekfFinal)}\u00a0m`,
              ]),
            ),
          ),
          el(
            "div",
            { class: "evidence-foot" },
            el(
              "p",
              {},
              `NIS is the squared miss of a fix over its expected spread. The gate rejects above ${shown(f.threshold)}, ` +
                `and on every seed it rejected all ${shown(f.cleanRejected)} good fixes from ${shown(f.cleanFromS)} to ${shown(f.cleanToS)}\u00a0s. ` +
                `In that time neither EKF got back to ${shown(f.settleLimitM)}\u00a0m or less for ${shown(f.settleDwellS)}\u00a0s on any seed.`,
            ),
            el("button", { class: "btn", type: "button", onclick: () => open("tour") }, "See it in the guided tour"),
          ),
        ],
      }),
    ],
  };
}

function m3Section(): Section {
  const f = M3_FACTS;
  const ten = f.runsPerCondition;
  return {
    title: "Ten seeds, seven conditions",
    nav: "Stress study (M3)",
    docs: ["m3_results.md"],
    body: [
      lead(
        `When GPS came back shifted, the gated EKF was worse in all ${shown(ten)} runs after an early outage and better in all ${shown(ten)} after a later one. ` +
          `If the robot had stood still before the later outage, it was worse in ${shown(f.weakStartWorse)} of ${shown(ten)}.`,
      ),
      figure({
        title: "Position error and settling",
        plain: true,
        body: [
          rangeKey(shown(ten), true),
          ...rangeChart({
            label: "Position RMSE and settling by stress condition",
            axis: "Position RMSE, meters, log scale",
            groups: M3_STRESS.map((row) => ({
              label: row.label,
              about: row.about,
              pattern: row.pattern,
              rows: (["ekf", "gated"] as const).map((method) => ({
                method,
                range: row[method],
                settled: row.settled && row.settled[method],
              })),
            })),
            outOf: ten,
          }),
        ],
        note:
          `Shifted fixes are off by ${pointText(SHIFTS.stress.points[0])}\u00a0m. ` +
          `Settled: error at or below ${shown(M2_FACTS.settleLimitM)}\u00a0m for ${shown(M2_FACTS.settleDwellS)}\u00a0s once GPS is good again. ` +
          `Eight settled runs still finished above ${shown(f.notDurableLimitM)}\u00a0m.`,
        tableNote: "Meters, median [lowest, highest].",
        table: table(
          "Whole-run position RMSE in meters, median [lowest, highest] of ten seeds, and settled runs",
          ["Condition", "Basic EKF", "Gated EKF", `Basic settled, of ${shown(ten)}`, `Gated settled, of ${shown(ten)}`],
          M3_STRESS.map((r) => [
            r.label,
            rangeCell(r.ekf),
            rangeCell(r.gated),
            r.settled ? shown(r.settled.ekf) : "n/a",
            r.settled ? shown(r.settled.gated) : "n/a",
          ]),
        ),
      }),
    ],
  };
}

function longSection(): Section {
  const f = LONG_FACTS;
  const ellipse = LONG_NEES.map((p) => ({ label: pointName(p), method: "ekf" as const, count: p.inside }));
  return {
    title: `A ${shown(f.outageS)} second outage, no faulty fixes`,
    nav: "Long outage",
    docs: ["long_outage_results.md"],
    body: [
      lead(`Over ${shown(f.seeds)} seeds the basic EKF became too sure of its position while GPS was off.`),
      figure({
        title: "Mean position NEES",
        body: [
          el(
            "p",
            { class: "small muted" },
            "NEES is the squared error over the uncertainty the filter reports: about 2 if that is right, higher if it is overconfident.",
          ),
          ...neesChart(),
        ],
        note: `The band is only a guide. With GPS on, ${shown(f.neesOnAtS)}\u00a0s came out above it too, at ${shown(f.neesOn)}.`,
        table: table(
          "Mean position NEES and ellipse coverage, basic EKF",
          ["Time", "Mean position NEES", "True position inside ellipse"],
          LONG_NEES.map((p) => [pointName(p), shown(p.positionNees), countText(p.inside)]),
        ),
      }),
      el(
        "div",
        { class: "evidence-pair" },
        figure({
          title: `Robot inside the filter's ${shown(f.ellipseLevel)}% ellipse, basic EKF`,
          body: units(ellipse, "Inside", "Outside"),
        }),
        figure({
          title: "Settled after GPS returned",
          body: units(
            [
              { label: IDENTITY.ekf.name, method: "ekf", count: f.settledEkf },
              { label: IDENTITY.gated.name, method: "gated", count: f.settledGated },
            ],
            "Settled",
            "Did not settle",
          ),
          note:
            `Settled runs can drift off again: the worst basic run settled and still ended ${shown(f.finalMaxEkf)}\u00a0m off. Worst gated: ${shown(f.finalMaxGated)}\u00a0m. ` +
            `Three of the four that did not settle rejected all ${shown(f.cleanRejected)} good fixes.`,
        }),
      ),
    ],
  };
}

function nextSection(): Section {
  const f = FOLLOW_UP;
  const item = (title: string, text: string, ...docs: DocName[]) =>
    el("li", {}, el("h3", {}, title), el("p", {}, text), el("p", { class: "evidence-source small" }, ...docs.map(docLink)));
  return {
    title: "What was tried next",
    nav: "Follow-up work",
    docs: [],
    body: [
      lead("Offline analysis only. None of it changed the filter on this site."),
      drawer(
        "Four analyses, with their reports",
        el(
          "ul",
          { class: "evidence-list" },
          item(
            "Sampled reference, two chosen recordings",
            `Paths were sampled from the gated EKF's own estimate at the start of the outage. Just before GPS returned, its ${shown(f.ellipseLevel)}% ellipse held ${shown(f.massAccepted)}% of them in one recording, and ${shown(f.massLockout)}% in the one that then locked out good GPS. These are shares of samples, not success rates.`,
            "conditional_reference_results.md",
          ),
          item(
            "One candidate correction",
            `The average came closer, but in the lockout recording that share fell from ${shown(f.baselineMass)}% to ${shown(f.candidateMass)}%. No navigation test followed.`,
            "position_moment_repaired_results.md",
          ),
          item(
            "Why that candidate loses uncertainty",
            `In small analytical cases with an uncertain heading, its ${shown(f.closureSteps)} prediction steps lost ${shown(f.closureLoss)}% of the variance along the path. How much of the recorded error this explains is not known.`,
            "prediction_closure.md",
          ),
          item(
            "Two sampling methods",
            "Tried on short synthetic sequences. The first failed its preset checks and was stopped. The second left some open and is on hold.",
            "trajectory_mixture_results.md",
            "observed_trajectory_results.md",
          ),
        ),
      ),
    ],
  };
}

function limitsSection(): Section {
  const item = (text: string) => el("li", {}, text);
  return {
    title: "What these studies do not show",
    nav: "Limits",
    body: [
      el(
        "ul",
        { class: "evidence-limits" },
        item("Which filter is better in general"),
        item("How a real robot would do: these wheels never slip"),
        item("How often a gate catches other GPS faults"),
        item("That a locked-out filter never recovers later"),
        item("That a recovery rule would help: none was tested"),
        item("Anything new from a rerun: that is a reproduction"),
      ),
    ],
  };
}

function checkSection(): Section {
  return {
    title: "Checks and licenses",
    nav: "Checks",
    body: [
      el(
        "div",
        {},
        drawer(
          "How this page was checked",
          el(
            "p",
            {},
            "Tests compare each number here with its report, and the browser filter with the native C++ program. A match says nothing about accuracy. Commands: ",
            el("a", { href: "https://github.com/rzcheng/Navtrace/blob/main/web/README.md", target: "_blank", rel: "noopener" }, "web/README.md"),
          ),
        ),
        drawer("Software licenses", el("pre", { class: "evidence-notices", tabindex: "0", "aria-label": "License notices" }, NOTICES)),
      ),
    ],
  };
}

// -------------------------------------------------------------------- view

/** Published study results and how this page was checked. */
export function mountEvidence(root: HTMLElement, app: App): Mounted {
  root.dataset.module = "evidence";
  const open = (view: ViewId) => app.store.set({ view });
  const sections = [m2Section(open), m3Section(), longSection(), nextSection(), limitsSection(), checkSection()];

  const smooth = () => (matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth");
  const blocks = sections.map(({ title, docs, body }, i) => {
    const heading = el("h2", { id: `evidence-section-${i}`, tabindex: "-1" }, title);
    return el("section", { class: "evidence-section", "aria-labelledby": heading.id }, el("div", { class: "evidence-head" }, heading, docs ? source(...docs) : null), ...body);
  });
  const jumps = sections.map(({ nav }, i) =>
    el(
      "button",
      {
        type: "button",
        class: "evidence-jump",
        onclick: () => {
          blocks[i].scrollIntoView({ behavior: smooth(), block: "start" });
          blocks[i].querySelector("h2")!.focus({ preventScroll: true });
        },
      },
      nav,
    ),
  );

  const view = el(
    "div",
    { class: "evidence" },
    el(
      "header",
      { class: "evidence-top" },
      el("h1", {}, "Published results"),
      el(
        "p",
        {},
        `Everything is simulated, with few seeds: ${M2_FAILURE.length}, ${shown(M3_FACTS.runsPerCondition)} and ${shown(LONG_FACTS.seeds)}. Nothing here is computed in your browser.`,
      ),
    ),
    el(
      "div",
      { class: "evidence-page" },
      el("nav", { class: "evidence-nav", "aria-label": "Sections of this page" }, ...jumps),
      el("div", { class: "evidence-main" }, ...blocks),
    ),
  );
  root.append(view);

  // Marks the section being read. The line sits a third of the way down.
  let active = -1;
  const observer = new IntersectionObserver(
    (entries) => {
      const hit = entries.find((entry) => entry.isIntersecting);
      const next = hit ? blocks.indexOf(hit.target as HTMLElement) : -1;
      if (next < 0 || next === active) return;
      jumps[active]?.removeAttribute("aria-current");
      jumps[next].setAttribute("aria-current", "true");
      active = next;
    },
    { rootMargin: "-33% 0px -66% 0px" },
  );
  blocks.forEach((block) => observer.observe(block));

  return {
    destroy() {
      observer.disconnect();
      view.remove();
      delete root.dataset.module;
    },
  };
}
