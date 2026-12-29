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
  docUrl,
  shown,
} from "../data/published.ts";
import type { DocName, NeesPoint, Published, PublishedCount, PublishedRange } from "../data/published.ts";
import { el, svg } from "../ui/dom.ts";
import { IDENTITY } from "../ui/identity.ts";

type Method = "dr" | "ekf" | "gated";
type Children = (Node | string | null)[];

// ------------------------------------------------------------ small pieces

const docLink = (doc: DocName) =>
  el("a", { class: "evidence-doc", href: docUrl(doc), target: "_blank", rel: "noopener" }, `docs/${doc}`);

/** The provenance line that every figure and quoted number sits under. */
const source = (...docs: DocName[]) =>
  el("p", { class: "evidence-source small" }, el("span", { class: "tag-study" }, "Published study"), ...docs.map(docLink));

const term = (name: string, ...rest: Children) => el("p", { class: "evidence-term" }, el("dfn", {}, name), ...rest);

const rangeText = (r: PublishedRange) => `${shown(r.median)} [${shown(r.low)}, ${shown(r.high)}]`;
const countText = (c: PublishedCount) => `${shown(c.count)} of ${shown(c.total)}`;

interface FigureOptions {
  title: string;
  lead: string;
  docs: DocName[];
  body: Node[];
  note?: string;
  table?: HTMLTableElement;
}

function figure({ title, lead, docs, body, note, table }: FigureOptions): HTMLElement {
  return el(
    "figure",
    { class: "evidence-figure" },
    el("figcaption", {}, el("h3", {}, title), el("p", { class: "muted" }, lead), source(...docs)),
    ...body,
    note ? el("p", { class: "evidence-note small muted" }, note) : null,
    table
      ? el("details", { class: "evidence-details" }, el("summary", {}, "Show these numbers as a table"), scroller(title, table))
      : null,
  );
}

/** Wide tables scroll inside their own box, which keyboards can reach. */
const scroller = (label: string, table: HTMLTableElement) =>
  el("div", { class: "scroll-x", tabindex: "0", role: "region", "aria-label": `Table: ${label}` }, table);

function table(caption: string, head: string[], rows: string[][], fit = false): HTMLTableElement {
  return el(
    "table",
    { class: `evidence-table${fit ? " evidence-table-fit" : ""}` },
    el("caption", { class: "visually-hidden" }, caption),
    el("thead", {}, el("tr", {}, ...head.map((text) => el("th", { scope: "col" }, text)))),
    el(
      "tbody",
      {},
      ...rows.map(([first, ...cells]) =>
        el("tr", {}, el("th", { scope: "row" }, first), ...cells.map((text) => el("td", {}, text))),
      ),
    ),
  );
}

/**
 * One tab stop per chart. Arrow keys, hover or tap pick a mark and the line
 * under the chart spells out its values.
 */
function pickable(list: HTMLElement, options: { node: HTMLElement; text: string }[], hint: string): HTMLElement {
  const readout = el("p", { class: "evidence-readout small" }, hint);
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
  rows: RangeRow[];
}

/** A result shared by every group, drawn once as a line through them all. */
interface RangeReference {
  label: string;
  range: PublishedRange;
}

const rangeWords = (r: PublishedRange) =>
  `median ${shown(r.median)}\u00a0m, lowest ${shown(r.low)}\u00a0m, highest ${shown(r.high)}\u00a0m.`;

function rangeChart(label: string, groups: RangeGroup[], outOf: Published | null, reference?: RangeReference): Node[] {
  const options: { node: HTMLElement; text: string }[] = [];
  const list = el("div", { class: `evidence-range${outOf ? " evidence-range-settled" : ""}`, "aria-label": label });
  const grid = () =>
    RMSE_AXIS.ticks.map((tick) => el("i", { class: "evidence-grid", style: { left: rmseX(tick) } }));

  list.append(
    el(
      "div",
      { class: "evidence-range-head evidence-row small", "aria-hidden": "true" },
      el("span", {}),
      el("span", { class: "evidence-axis-title" }, "Position RMSE in meters, log scale"),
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
      el("span", {}),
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

  for (const { label: name, about, rows: results } of groups) {
    // Keeps a number and its unit on one line.
    const group = { label: name, about: about.replace(/(\d) s\b/g, "$1\u00a0s"), rows: results };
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
          el("span", { class: "small muted" }, group.about),
        ),
        el("div", { class: "evidence-rows", role: "presentation" }, ...rows),
      ),
    );
  }

  body.append(ticks("bottom"));
  return [list, pickable(list, options, "Hover, tap or use the arrow keys to read a row.")];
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
      c ? el("span", { class: "evidence-num" }, countText(c)) : el("span", { class: "muted" }, "No faults in this case"),
    );
  return el(
    "div",
    { class: "evidence-gate" },
    el(
      "div",
      { class: "evidence-gate-row evidence-gate-head", "aria-hidden": "true" },
      el("span", {}),
      el("span", {}, el("b", {}, "Faulty fixes rejected"), el("span", { class: "small muted" }, "What the gate is for")),
      el("span", {}, el("b", {}, "Good fixes rejected"), el("span", { class: "small muted" }, "What it costs")),
    ),
    ...M2_GATE.map((row) =>
      el(
        "div",
        { class: "evidence-gate-row" },
        el("b", {}, row.label),
        bar("Faulty fixes rejected", row.injected),
        bar("Good fixes rejected", row.clean),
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
    el("li", {}, el("i", { class: "evidence-key-band" }), `Approximate ${shown(LONG_FACTS.neesLevel)}% range for the mean of ${shown(LONG_FACTS.seeds)} runs if the reported uncertainty were right: ${shown(neesLow)} to ${shown(neesHigh)}`),
  );
  return [key, plot, pickable(plot, points, "Hover, tap or use the arrow keys to read a point.")];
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
  body: Node[];
}

function m2Section(open: (view: ViewId) => void): Section {
  const f = M2_FACTS;
  const methods = ["ekf", "gated"] as const;
  // Dead reckoning never reads GPS, so all five cases print the same result.
  const deadReckoning = M2_RMSE[0]!.dr;
  return {
    title: "GPS faults",
    nav: "GPS faults (M2)",
    body: [
      el(
        "p",
        { class: "evidence-lead" },
        "Study M2 broke the GPS in four ways and replayed each recording through dead reckoning, the basic EKF and the gated EKF. The gate lowered the error on all three seeds for spikes and for a sustained offset. It raised the error on all three seeds when GPS was lost early and came back shifted.",
      ),
      source("m2_results.md", "m2_protocol.md"),
      term(
        "RMSE",
        ", root mean square error, is the typical distance between the estimated and the true position over a whole run, with large misses counting more.",
      ),
      figure({
        title: "Position error in each case",
        lead: "The mark is the median of three seeds. The bar runs from the lowest seed to the highest. It shows spread, not a confidence interval.",
        docs: ["m2_results.md"],
        body: rangeChart(
          "Position RMSE by GPS case and method",
          M2_RMSE.map((row) => ({
            label: row.label,
            about: row.about,
            rows: methods.map((method) => ({ method, range: row[method] })),
          })),
          null,
          { label: IDENTITY.dr.name, range: deadReckoning },
        ),
        note: `Dead reckoning ignores GPS, which is why its result never changes. Its three seeds ran from ${shown(deadReckoning.low)} to ${shown(deadReckoning.high)}\u00a0m.`,
        table: table(
          "Whole-run position RMSE in meters, median [lowest, highest] of three seeds",
          ["Case", "Dead reckoning", "Basic EKF", "Gated EKF"],
          M2_RMSE.map((r) => [r.label, rangeText(r.dr), rangeText(r.ekf), rangeText(r.gated)]),
        ),
      }),
      figure({
        title: "What the gate rejected",
        lead: "The gate drops a GPS fix that lands too far from where the filter expects it. It cannot tell a bad fix from a good fix that contradicts a wrong estimate.",
        docs: ["m2_results.md"],
        body: [gateChart()],
        note: "Bars show the share of fixes, pooled over the three seeds. These are counts for these faults, not a detection rate. The basic EKF accepted every fix.",
      }),
      figure({
        title: "The failure, seed by seed",
        lead:
          `After the early dropout and shifted return, good GPS ran from ${shown(f.cleanFromS)} to ${shown(f.cleanToS)}\u00a0s. ` +
          `The gated EKF rejected all ${shown(f.cleanRejected)} good fixes on every seed.`,
        docs: ["m2_results.md"],
        body: [
          scroller(
            "The failure, seed by seed",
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
              true,
            ),
          ),
          el(
            "div",
            { class: "evidence-prose" },
            term(
              "NIS",
              `, normalized innovation squared, is how far a fix lands from the prediction, measured against the uncertainty the filter reports. The gate rejects anything above ${shown(f.threshold)}.`,
            ),
            el(
              "p",
              {},
              `Seeds 70002 and 70003 accepted shifted fixes, became confident around the wrong place, and then refused the good ones. Seed 70001 accepted none of them. It had already drifted ${shown(f.driftM)}\u00a0m before GPS came back.`,
            ),
            term(
              "Settling",
              ` means the position error stays at or below ${shown(f.settleLimitM)}\u00a0m for a full ${shown(f.settleDwellS)}\u00a0s after good GPS returns. In this case neither EKF settled on any seed within the ${shown(f.followUpS)}\u00a0s that were left.`,
            ),
            el(
              "p",
              {},
              el("button", { class: "btn", type: "button", onclick: () => open("tour") }, "Walk through this failure"),
            ),
          ),
        ],
      }),
    ],
  };
}

function m3Section(): Section {
  const ten = M3_FACTS.runsPerCondition;
  return {
    title: "Ten seeds, seven conditions",
    nav: "Stress study (M3)",
    body: [
      el(
        "p",
        { class: "evidence-lead" },
        `Study M3 ran both filters on ${shown(ten)} new seeds in seven paired conditions. With a shifted return after an early outage, the gated EKF was worse in all ${shown(ten)} runs. With the same shift after a later outage, it was better in all ${shown(ten)}.`,
      ),
      source("m3_results.md", "m3_protocol.md"),
      figure({
        title: "Position error and settling",
        lead: `Same axis as the chart above. The last column counts how many of ${shown(ten)} runs settled after good GPS returned.`,
        docs: ["m3_results.md"],
        body: rangeChart(
          "Position RMSE and settling by stress condition",
          M3_STRESS.map((row) => ({
            label: row.label,
            about: row.about,
            rows: (["ekf", "gated"] as const).map((method) => ({
              method,
              range: row[method],
              settled: row.settled && row.settled[method],
            })),
          })),
          ten,
        ),
        note: `Settled does not mean recovered for good: eight runs met the test and still finished more than ${shown(M3_FACTS.notDurableLimitM)}\u00a0m from the truth.`,
        table: table(
          "Whole-run position RMSE in meters, median [lowest, highest] of ten seeds, and settled runs",
          ["Condition", "Basic EKF", "Gated EKF", "Basic settled", "Gated settled"],
          M3_STRESS.map((r) => [
            r.label,
            rangeText(r.ekf),
            rangeText(r.gated),
            r.settled ? `${shown(r.settled.ekf)} of ${shown(ten)}` : "n/a",
            r.settled ? `${shown(r.settled.gated)} of ${shown(ten)}` : "n/a",
          ]),
        ),
      }),
      el(
        "p",
        {},
        "In the weak-start conditions the robot barely moves before the outage, so the filter learns little about its heading and gyro bias. There, some gated runs failed to settle even though every returning fix was good. A bad fix is one way into this failure, not a requirement for it.",
      ),
    ],
  };
}

function longSection(): Section {
  const f = LONG_FACTS;
  const ellipse = LONG_NEES.map((p) => ({ label: pointName(p), method: "ekf" as const, count: p.inside }));
  return {
    title: `A ${shown(f.outageS)} second outage with no faults at all`,
    nav: "Long outage",
    body: [
      el(
        "p",
        { class: "evidence-lead" },
        `In this study every GPS fix was good and the simulated noise matched what the filter assumes. Over ${shown(f.seeds)} seeds the filter still became too sure of its position while GPS was off.`,
      ),
      source("long_outage_results.md"),
      term(
        "NEES",
        ", normalized estimation error squared, divides the squared error by the uncertainty the filter reports. For a position in two dimensions it should average close to 2, and much larger values mean the filter is overconfident.",
      ),
      figure({
        title: "Overconfidence grows while GPS is off",
        lead: `Mean position NEES of the basic EKF over ${shown(f.seeds)} seeds.`,
        docs: ["long_outage_results.md"],
        body: neesChart(),
        note: `Dots are the measured times and the line only joins them. The gray range is a guide, not a pass or fail limit: with GPS on, one other time in the report, ${shown(f.neesOnAtS)}\u00a0s, was slightly above it at ${shown(f.neesOn)}. Just before GPS returned, ${shown(f.neesNarrow)} of the mean came from the narrow direction of each run's ellipse and ${shown(f.neesWide)} from the wide one. A long ellipse can still be badly wrong across its short side.`,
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
          title: "Was the robot inside the ellipse?",
          lead: `The filter reports an ellipse meant to hold the true position ${shown(f.ellipseLevel)}% of the time. Basic EKF, one mark per run.`,
          docs: ["long_outage_results.md"],
          body: units(ellipse, "Inside", "Outside"),
        }),
        figure({
          title: "Did the run settle after GPS returned?",
          lead: "Same recordings through both filters, one mark per run.",
          docs: ["long_outage_results.md"],
          body: [
            ...units(
              [
                { label: IDENTITY.ekf.name, method: "ekf", count: f.settledEkf },
                { label: IDENTITY.gated.name, method: "gated", count: f.settledGated },
              ],
              "Settled",
              "Did not settle",
            ),
            el(
              "p",
              {},
              `Three of the four gated runs that did not settle rejected all ${shown(f.cleanRejected)} good fixes after the outage. The worst ended ${shown(f.finalMaxGated)}\u00a0m away. The worst basic run ended ${shown(f.finalMaxEkf)}\u00a0m away, after having settled.`,
            ),
            el(
              "p",
              {},
              `A median hides this. The median RMSE was ${shown(f.medianEkf)}\u00a0m for the basic EKF and ${shown(f.medianGated)}\u00a0m for the gated EKF.`,
            ),
          ],
        }),
      ),
    ],
  };
}

function nextSection(): Section {
  const f = FOLLOW_UP;
  const item = (title: string, text: string, ...docs: DocName[]) =>
    el("li", {}, el("h3", {}, title), el("p", {}, text), source(...docs));
  return {
    title: "What was tried next, and where it stopped",
    nav: "Follow-up work",
    body: [
      el(
        "p",
        { class: "evidence-lead" },
        "Later work looked at why the ellipse goes wrong. It was all offline analysis. None of it changed the estimator that this site runs.",
      ),
      el(
        "ul",
        { class: "evidence-list" },
        item(
          "A sampled reference for two recordings",
          `Starting from the filter's own estimate just before the outage, many possible paths were sampled under the same motion model, to check the filter's approximation. Just before GPS returned, the filter's nominal ${shown(f.ellipseLevel)}% ellipse held ${shown(f.massAccepted)}% of those samples in the recording that later accepted GPS, and ${shown(f.massLockout)}% in the one that locked it out. These are shares of samples in two chosen recordings, not success rates.`,
          "conditional_reference_results.md",
        ),
        item(
          "One candidate correction",
          `It brought the average position closer to the reference but left the ellipse too thin. In the lockout recording the ellipse held ${shown(f.candidateMass)}% of the samples, down from ${shown(f.baselineMass)}%. The candidate was not taken to a navigation test.`,
          "position_moment_repaired_results.md",
        ),
        item(
          "Why that candidate loses uncertainty",
          `In ${shown(f.closureFixtures)} small analytical cases, prediction alone was enough. Where heading was uncertain, ${shown(f.closureSteps)} steps lost ${shown(f.closureLoss)}% of the variance along the direction of travel. This does not say how much of the recorded error comes from the same cause.`,
          "prediction_closure.md",
        ),
        item(
          "Two sampling methods",
          "Both were tried only on short synthetic sequences. The first ended with a no-go decision and the second was deferred.",
          "trajectory_mixture_results.md",
          "observed_trajectory_results.md",
        ),
      ),
    ],
  };
}

function limitsSection(): Section {
  const item = (bold: string, text: string) => el("li", {}, el("b", {}, bold), ` ${text}`);
  return {
    title: "What these studies do not show",
    nav: "What they do not show",
    body: [
      el(
        "ul",
        { class: "evidence-limits" },
        item("That either filter is better in general.", "Each has the lower error in some cases and the higher error in others, and no method is recommended as a default."),
        item("How a real robot would do.", "Everything is simulated. The wheels never slip and the gyro bias is constant in the fault and stress studies."),
        item("How often a gate catches bad GPS.", "The rejection counts belong to the faults that were injected here."),
        item("That a locked-out filter never recovers.", "It did not recover in the time that was simulated."),
        item("That the reported uncertainty can be trusted.", "The long outage study found the opposite during an outage."),
        item("That a reset or recovery rule would help.", "None was added or tested."),
      ),
      source("m2_results.md", "m3_results.md", "long_outage_results.md"),
    ],
  };
}

function checkSection(): Section {
  return {
    title: "How this page was checked",
    nav: "How this was checked",
    body: [
      el(
        "div",
        { class: "evidence-checks" },
        el(
          "div",
          {},
          el("h3", {}, "The published numbers"),
          el(
            "p",
            {},
            "Each number is stored next to the exact line of the report it came from. ",
            el("code", {}, "npm test"),
            " opens the reports and fails if a line has changed, or if a table here no longer matches the table there.",
          ),
          el("h3", {}, "The live runs"),
          el(
            "p",
            {},
            "The other views run the project's C++ filter, compiled to WebAssembly so a browser can execute it. ",
            el("code", {}, "npm run verify"),
            " feeds the same recordings to that build and to the native program and compares what comes out. It also compares the page's simulator and error measures with the project's Python tools.",
          ),
          el(
            "p",
            {},
            "A pass means the browser reproduces the native program on those recordings. It says nothing about whether the filter is accurate. The last digits can differ, because the native build adds numbers in pairs and uses another math library. The script measures those differences, prints them and holds them to a limit. No pass count is printed here, because a typed count can go stale. Run it and read what it says.",
          ),
        ),
        el(
          "div",
          {},
          el("h3", {}, "Run the checks yourself"),
          el(
            "p",
            {},
            "First build the native program and set up Python as described in the ",
            el("a", { href: "https://github.com/rzcheng/Navtrace#setup-and-run", target: "_blank", rel: "noopener" }, "project README"),
            ". Then, from the repository root (the engine step compiles the C++ filter to WebAssembly):",
          ),
          el("pre", { class: "evidence-code", tabindex: "0", "aria-label": "Commands" }, "cd web\nnpm ci\nnpm run engine\nnpm test\nnpm run verify"),
          el("h3", {}, "Live runs are demos"),
          el(
            "p",
            {},
            "Anything under a ",
            el("span", { class: "tag-live" }, "Live demo"),
            " tag was computed a moment ago in your browser. It is there to explain, not to add evidence. Replaying seeds 70001 to 70003 reproduces a study that has already been read. It is not new validation.",
          ),
        ),
      ),
      el(
        "details",
        { class: "evidence-details" },
        el("summary", {}, "Licenses of the software in this page"),
        el("pre", { class: "evidence-notices", tabindex: "0", "aria-label": "License notices" }, NOTICES),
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
  const blocks = sections.map(({ title, body }, i) => {
    const heading = el("h2", { id: `evidence-section-${i}`, tabindex: "-1" }, title);
    return el("section", { class: "evidence-section", "aria-labelledby": heading.id }, heading, ...body);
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
      el(
        "div",
        { class: "evidence-top-inner" },
        el(
          "div",
          {},
          el("h1", {}, "What the studies measured"),
          el(
            "p",
            { class: "evidence-intro" },
            "These results come from the project's own reports, written before this site was built. The filter runs used the native C++ program, and the follow-up analyses were done offline in Python. Nothing in this view is computed in your browser.",
          ),
          el("button", { class: "btn btn-primary", type: "button", onclick: () => open("lab") }, "Go to the live demo"),
        ),
        el(
          "div",
          { class: "evidence-sign" },
          el("h2", {}, "Before you read the charts"),
          el(
            "ul",
            {},
            el("li", {}, "All data is synthetic. No real robot was involved."),
            el("li", {}, `There are few seeds: ${M2_FAILURE.length} in M2, ${shown(M3_FACTS.runsPerCondition)} in the M3 stress study and ${shown(LONG_FACTS.seeds)} in the long outage study. M3 also ran ${shown(M3_FACTS.sanityRuns)} seeds in a short check that is not shown here. A seed fixes the random noise of one recording.`),
            el("li", {}, "M2 used a single trajectory."),
            el("li", {}, "Every one of these seeds has been looked at, so running it again is a reproduction and not a new test."),
          ),
          source("m2_results.md", "m3_results.md", "long_outage_results.md"),
        ),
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
