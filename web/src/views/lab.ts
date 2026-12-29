import "../styles/lab.css";
import { mountChart } from "../charts/charts.ts";
import type { ChartId } from "../charts/charts.ts";
import type { App, Mounted } from "../core/app.ts";
import { DEFAULT_SPEC, DEVELOPMENT_SEED } from "../core/config.ts";
import { METHODS } from "../core/contract.ts";
import type { AppState, Outage } from "../core/contract.ts";
import { createStage } from "../scene/stage.ts";
import { mountControls } from "../ui/controls.ts";
import { el, svg } from "../ui/dom.ts";
import { mountLegend } from "../ui/legend.ts";
import { mountReadouts } from "../ui/readouts.ts";
import { mountTimeline } from "../ui/timeline.ts";

/** Below this the page scrolls and one tab row switches all three panels. */
const PHONE = "(max-width: 759px)";
/** From here up the panels stand on the stage. Matches shell.css. */
const DOCKED = "(min-width: 960px)";
/** Room for the full legend beside the robot; below this it starts as a strip. */
const LEGEND_ROOM = "(min-width: 1680px)";
/** The closed legend is about this tall; opening it does not move the track. */
const LEGEND_STRIP_PX = 78;
/** Free stage width from which the legend strip no longer spans the track. */
const LEGEND_CLEAR_PX = 740;
/** Room for the stage between two open panels. */
const WIDE = "(min-width: 1280px)";

const MAIN_CHARTS: readonly ChartId[] = ["error", "uncertainty", "nis"];
const MORE_CHARTS: readonly ChartId[] = ["heading", "bias"];
/** The jump button lands this long before the outage, so its start is seen. */
const LEAD_IN_S = 1;

type TabId = "controls" | "charts" | "numbers";
const TABS: readonly { id: TabId; name: string }[] = [
  { id: "controls", name: "Controls" },
  { id: "charts", name: "Charts" },
  { id: "numbers", name: "Numbers" },
];

/** Apps that have already had their opening run. */
const opened = new WeakSet<App>();

/** Main view: stage, controls, charts and timeline. */
export function mountLab(root: HTMLElement, app: App): Mounted {
  const { store } = app;
  const stops: (() => void)[] = [];
  const parts: Mounted[] = [];
  const phone = window.matchMedia(PHONE);
  const docked = window.matchMedia(DOCKED);
  const wide = window.matchMedia(WIDE);

  // ---------------------------------------------------------------- intro

  const action = el("button", { class: "btn btn-primary lab-action", type: "button", onclick: runAction });
  const intro = el(
    "header",
    { class: "lab-intro" },
    el("h1", { class: "lab-title" }, "Test a robot\u2019s position filter against GPS faults"),
    el(
      "p",
      {},
      "See how three position estimates hold up when a simulated robot loses GPS or receives wrong fixes.",
    ),
    action,
  );

  /** The first outage that begins after the start, if this recording has one. */
  const firstOutage = (state: AppState): Outage | undefined => state.spec.outages.find((o) => o.startUs > 0);

  function runAction(): void {
    const outage = firstOutage(store.get());
    if (outage) app.seek(outage.startUs / 1e6 - LEAD_IN_S);
    else {
      app.loadPreset(app.presetById("dropout"));
      app.seek(0);
    }
    app.play();
    if (!docked.matches) window.scrollTo({ top: 0 });
  }
  stops.push(
    store.watch(
      (s) => (firstOutage(s) ? "Jump to the GPS outage" : "Load a run with a GPS outage"),
      (text) => (action.textContent = text),
    ),
  );

  // --------------------------------------------------------------- panels

  const controls = el("div", { class: "lab-controls-body" });
  const hideControls = panelButton("left", "Controls");
  const left = el(
    "section",
    { class: "lab-panel lab-left", id: "lab-left", "aria-label": "Controls" },
    intro,
    controls,
  );

  const chartsPanel = el("div", { class: "lab-tabpanel lab-charts" });
  const numbersPanel = el("div", { class: "lab-tabpanel lab-numbers" });
  const panels: Record<TabId, HTMLElement> = { controls, charts: chartsPanel, numbers: numbersPanel };
  const tabs = TABS.map(({ id, name }) =>
    el(
      "button",
      { class: "lab-tab", type: "button", role: "tab", id: `lab-tab-${id}`, "data-tab": id, onclick: () => select(id) },
      name,
    ),
  );
  const tablist = el("div", { class: "lab-tabs", role: "tablist", "aria-label": "Panels" }, ...tabs);
  const hideResults = panelButton("right", "Charts");
  const right = el(
    "section",
    { class: "lab-panel lab-right", id: "lab-right", "aria-label": "Charts and numbers" },
    tablist,
    chartsPanel,
    numbersPanel,
  );

  // ---------------------------------------------------------------- stage

  const legend = el("div", { class: "lab-legend" });
  const credit = el("p", { class: "lab-credit" });
  const stage = el("div", { class: "lab-stage" });
  const timeline = el("div", { class: "lab-timeline" });
  const lab = el(
    "div",
    { class: "lab" },
    el("div", { class: "lab-view" }, stage, legend),
    timeline,
    left,
    right,
    credit,
    hideControls,
    hideResults,
  );
  root.append(lab);

  // --------------------------------------------------------- opening panels

  let tab: TabId = phone.matches ? "controls" : "charts";
  const open = { left: true, right: wide.matches };
  let charts: Mounted | null = null;
  let numbers: Mounted | null = null;

  /** Hidden charts and tables are taken down, so they cost nothing. */
  function render(): void {
    const isPhone = phone.matches;
    if (!isPhone && tab === "controls") tab = "charts";
    const showLeft = !docked.matches || open.left;
    const showRight = !docked.matches || open.right;
    lab.toggleAttribute("data-left", showLeft);
    lab.toggleAttribute("data-right", showRight);
    // The heading stays readable when the panel is folded away.
    controls.inert = action.inert = !showLeft;
    right.hidden = !showRight;

    for (const node of tabs) {
      const id = node.dataset.tab as TabId;
      const selected = id === tab;
      node.hidden = id === "controls" && !isPhone;
      node.setAttribute("aria-selected", String(selected));
      node.setAttribute("aria-controls", `lab-panel-${id}`);
      node.tabIndex = selected ? 0 : -1;
    }
    for (const { id } of TABS) {
      const panel = panels[id];
      const isTab = isPhone || id !== "controls";
      panel.id = `lab-panel-${id}`;
      panel.hidden = isTab && id !== tab;
      if (isTab) {
        panel.setAttribute("role", "tabpanel");
        panel.setAttribute("aria-labelledby", `lab-tab-${id}`);
      } else {
        panel.removeAttribute("role");
        panel.removeAttribute("aria-labelledby");
      }
    }
    hideControls.setAttribute("aria-expanded", String(open.left));
    hideResults.setAttribute("aria-expanded", String(open.right));

    const wantCharts = showRight && tab === "charts";
    const wantNumbers = showRight && tab === "numbers";
    if (!wantCharts) {
      charts?.destroy();
      charts = null;
    } else charts ??= mountCharts(chartsPanel, app);
    if (!wantNumbers) {
      numbers?.destroy();
      numbers = null;
    } else numbers ??= mountReadouts(numbersPanel, app);
    measure();
  }

  /** Tells the stage how much of it the panels cover, in pixels. */
  function measure(): void {
    const frame = stage.getBoundingClientRect();
    const covers = {
      left: docked.matches && open.left ? left.getBoundingClientRect().right - frame.left : 0,
      right: docked.matches && open.right ? frame.right - right.getBoundingClientRect().left : 0,
      bottom: docked.matches && !credit.hidden ? frame.bottom - credit.getBoundingClientRect().top : 0,
    };
    // In a narrow view the legend strip spans the top of the track.
    const free = frame.width - covers.left - covers.right;
    const strip = legend.getBoundingClientRect();
    const top = free < LEGEND_CLEAR_PX ? strip.top - frame.top + Math.min(LEGEND_STRIP_PX, strip.height) : 0;
    for (const [side, size] of Object.entries({ ...covers, top })) {
      stage.style.setProperty(`--stage-inset-${side}`, `${Math.max(0, Math.round(size))}px`);
    }
  }
  const sizes = new ResizeObserver(measure);
  for (const node of [stage, left, right, credit, legend]) sizes.observe(node);

  function select(id: TabId, focus = false): void {
    tab = id;
    render();
    if (focus) tabs.find((node) => node.dataset.tab === id)?.focus();
  }

  /** On a smaller window the two panels take turns. */
  function togglePanel(side: "left" | "right"): void {
    open[side] = !open[side];
    if (open[side] && !wide.matches) open[side === "left" ? "right" : "left"] = false;
    render();
  }
  hideControls.addEventListener("click", () => togglePanel("left"));
  hideResults.addEventListener("click", () => togglePanel("right"));

  tablist.addEventListener("keydown", (event) => {
    const shown = TABS.filter(({ id }) => phone.matches || id !== "controls").map(({ id }) => id);
    const at = shown.indexOf(tab);
    const next: Record<string, number> = {
      ArrowRight: (at + 1) % shown.length,
      ArrowLeft: (at + shown.length - 1) % shown.length,
      Home: 0,
      End: shown.length - 1,
    };
    const target = next[event.key];
    if (target === undefined) return;
    event.preventDefault();
    select(shown[target]!, true);
  });

  const onWide = () => {
    open.left = true;
    open.right = wide.matches;
    render();
  };
  wide.addEventListener("change", onWide);
  phone.addEventListener("change", render);
  docked.addEventListener("change", render);

  // --------------------------------------------------------------- credit

  stops.push(
    store.watch(
      (s) => (s.result ? app.engine : null),
      (engine) => {
        credit.hidden = engine === null;
        if (!engine) return;
        const hash = engine.info.sources["src/ekf.cpp"]?.slice(0, 8);
        credit.replaceChildren(
          el("span", { class: "tag-live" }, "Live demo"),
          el(
            "span",
            {},
            "The project\u2019s own C++ filter, compiled to WebAssembly",
            ` (${engine.info.compiler}${hash ? `, src/ekf.cpp ${hash}` : ""}). `,
            "Runs here are demos, not evidence. ",
            el("a", { href: "#evidence" }, "See the published studies"),
          ),
        );
      },
    ),
  );

  // -------------------------------------------------------------- mounting

  parts.push(createStage(stage, app, { panes: [{ id: "lab", label: "", methods: METHODS }] }));
  parts.push(mountLegend(legend, app));
  // Next to two panels the open legend would cover the start of the track.
  if (!window.matchMedia(LEGEND_ROOM).matches) {
    legend.querySelector<HTMLButtonElement>('.legend-expand[aria-expanded="true"]')?.click();
  }
  parts.push(mountTimeline(timeline, app));
  parts.push(mountControls(controls, app));
  render();

  // The first visit opens on a run already in use. A recording that someone
  // chose in another view is left alone.
  if (!opened.has(app)) {
    opened.add(app);
    if (store.get().spec === DEFAULT_SPEC) openFirstRun();
  }

  function openFirstRun(): void {
    app.loadPreset(app.presetById("dropout"), DEVELOPMENT_SEED);
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const { spec } = store.get();
    const start = (state: AppState): boolean => {
      if (state.result?.recording.spec !== spec) return state.spec !== spec;
      // Wait until every listener has seen this result.
      queueMicrotask(() => {
        if (lab.isConnected) app.play();
      });
      return true;
    };
    const stop = store.subscribe((state) => {
      if (start(state)) stop();
    });
    stops.push(stop);
  }

  return {
    destroy() {
      for (const stop of stops) stop();
      sizes.disconnect();
      for (const part of parts) part.destroy();
      charts?.destroy();
      numbers?.destroy();
      wide.removeEventListener("change", onWide);
      phone.removeEventListener("change", render);
      docked.removeEventListener("change", render);
      lab.remove();
    },
  };
}

/** Folds one docked panel away. Folded, it is all that is left of the panel. */
function panelButton(side: "left" | "right", name: string): HTMLButtonElement {
  return el(
    "button",
    { class: `btn lab-fold lab-fold-${side}`, type: "button", "aria-controls": `lab-${side}` },
    svg(
      "svg",
      { viewBox: "0 0 20 20", width: 20, height: 20, "aria-hidden": "true" },
      svg("path", { d: side === "left" ? "M12.5 4 6.5 10l6 6" : "M7.5 4l6 6-6 6" }),
    ),
    el("span", { class: "lab-fold-name" }, name, el("span", { class: "visually-hidden" }, " panel")),
  );
}

/** The three main charts, with heading and bias behind a switch. */
function mountCharts(root: HTMLElement, app: App): Mounted {
  const mounted: Mounted[] = [];
  let extra: Mounted[] = [];
  const add = (parent: HTMLElement, chart: ChartId): Mounted => {
    const box = el("div", { class: "lab-chart" });
    parent.append(box);
    return mountChart(box, app, { chart });
  };
  const main = el("div", { class: "lab-chart-list" });
  const more = el("div", { class: "lab-chart-list", id: "lab-more-charts" });
  const toggle = el("input", {
    type: "checkbox",
    role: "switch",
    "aria-controls": "lab-more-charts",
    onchange: () => {
      if (toggle.checked) extra = MORE_CHARTS.map((chart) => add(more, chart));
      else {
        for (const chart of extra) chart.destroy();
        extra = [];
        more.replaceChildren();
      }
    },
  });
  const row = el("label", { class: "lab-more" }, toggle, "Heading and gyro bias charts");
  root.append(main, row, more);
  mounted.push(...MAIN_CHARTS.map((chart) => add(main, chart)));
  return {
    destroy() {
      for (const chart of [...mounted, ...extra]) chart.destroy();
      root.replaceChildren();
    },
  };
}
