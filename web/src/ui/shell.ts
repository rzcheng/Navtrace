import "../styles/shell.css";
import type { App, Mounted } from "../core/app.ts";
import { DEFAULT_SPEC } from "../core/config.ts";
import type { AppState, ViewId } from "../core/contract.ts";
import { mountCompare } from "../views/compare.ts";
import { mountEvidence } from "../views/evidence.ts";
import { mountLab } from "../views/lab.ts";
import { mountLearn } from "../views/learn.ts";
import { mountTour } from "../views/tour.ts";
import { el } from "./dom.ts";

interface View {
  title: string;
  mount: (root: HTMLElement, app: App) => Mounted;
  /** Needs a finished run and the 3D stage, and fills the window on desktop. */
  live: boolean;
}

const VIEWS: Record<ViewId, View> = {
  lab: { title: "NavTrace Lab", mount: mountLab, live: true },
  compare: { title: "Compare | NavTrace Lab", mount: mountCompare, live: true },
  tour: { title: "Guided tour | NavTrace Lab", mount: mountTour, live: true },
  learn: { title: "How it works | NavTrace Lab", mount: mountLearn, live: false },
  evidence: { title: "Evidence | NavTrace Lab", mount: mountEvidence, live: false },
};

/** The view named by the address, or null for an unknown one such as #main. */
function viewFromHash(): ViewId | null {
  // The site's own address, with no hash, is the lab.
  const id = location.hash.slice(1) || "lab";
  return Object.hasOwn(VIEWS, id) ? (id as ViewId) : null;
}

/** Where the reader was in one entry of the browser's history. */
interface Place {
  page: number;
  main: number;
  /** The control that had focus, by order, and its text to check it by. */
  focus: { index: number; text: string } | null;
}

/** Marks a history entry, so going back to it can be told from a new visit. */
const ENTRY_KEY = "navtraceEntry";
const FOCUSABLE = "a[href], button, input, select, summary, [tabindex='0']";

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Navigation, routing, loading and errors. The header, main element and
 * loading block are already in index.html; this brings them to life. Only the
 * active view is mounted, each time into a fresh element.
 */
export function mountShell(root: HTMLElement, app: App): Mounted {
  const find = <T extends HTMLElement>(selector: string): T => {
    const node = root.querySelector<T>(selector);
    if (!node) throw new Error(`index.html is missing ${selector}`);
    return node;
  };
  const main = find("#main");
  const body = find(".shell-body");
  const cover = find(".shell-cover");
  const notices = find(".shell-notices");
  const nav = find(".shell-nav");
  const skip = find(".shell-skip");
  const loading = find(".shell-loading");
  const links = [...nav.querySelectorAll("a")];

  let mounted: Mounted | null = null;
  let current: ViewId | null = null;
  let webglHidden = false;
  const places = new Map<number, Place>();
  let entry = 0;
  /** Scroll offsets as last drawn. The browser may move the page before hashchange. */
  const seen = { page: 0, main: 0 };
  let stopRestoring = () => {};
  let destroyed = false;

  // ---------------------------------------------------------------- views

  function unmount(): void {
    try {
      mounted?.destroy();
    } catch (error) {
      console.error(error);
    }
    mounted = null;
    main.replaceChildren();
  }

  function mountView(id: ViewId): void {
    unmount();
    const container = el("div", { class: "shell-view" });
    main.append(container);
    try {
      mounted = VIEWS[id].mount(container, app);
    } catch (error) {
      console.error(error);
      main.replaceChildren(
        el(
          "div",
          { class: "shell-message", role: "alert" },
          el("h1", {}, "This view could not start"),
          el("p", {}, "The other views may still work. The browser reported:"),
          el("pre", { class: "shell-reason" }, messageOf(error)),
          el("button", { class: "btn btn-primary", type: "button", onclick: () => mountView(id) }, "Try again"),
        ),
      );
    }
  }

  /** On phones the row of tabs scrolls sideways. */
  function centre(link: HTMLElement): void {
    nav.scrollLeft = link.offsetLeft - (nav.clientWidth - link.offsetWidth) / 2;
  }

  function markCurrent(id: ViewId): void {
    for (const link of links) {
      const active = link.hash === `#${id}`;
      if (!active) link.removeAttribute("aria-current");
      else {
        link.setAttribute("aria-current", "page");
        centre(link);
      }
    }
  }

  function focusHeading(): void {
    const heading = main.querySelector<HTMLElement>("h1") ?? main.querySelector<HTMLElement>("h2") ?? main;
    if (!heading.hasAttribute("tabindex")) heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }

  // ------------------------------------------------ the reader's place

  const focusables = () => [...main.querySelectorAll<HTMLElement>(FOCUSABLE)];

  function rememberPlace(): void {
    const nodes = focusables();
    const index = nodes.indexOf(document.activeElement as HTMLElement);
    places.set(entry, { ...seen, focus: index < 0 ? null : { index, text: nodes[index]!.textContent } });
  }

  /** Moves to the current history entry and returns the place left there, if any. */
  function enterHistory(): Place | undefined {
    const state = history.state as Record<string, unknown> | null;
    const known = state?.[ENTRY_KEY];
    if (typeof known === "number") {
      entry = known;
      return places.get(known);
    }
    // Clock based, so a reload never reuses the number of an older entry.
    entry = performance.timeOrigin + performance.now();
    history.replaceState({ ...state, [ENTRY_KEY]: entry }, "");
    return undefined;
  }

  /** Sections that load late make the page taller, so this keeps trying for a while. */
  function restorePlace(place: Place): void {
    const scroll = () => {
      window.scrollTo(0, place.page);
      main.scrollTop = place.main;
    };
    const watcher = new ResizeObserver(() => {
      scroll();
      if (Math.abs(window.scrollY - place.page) < 2) stopRestoring();
    });
    const timer = window.setTimeout(() => stopRestoring(), 3000);
    const input = ["wheel", "touchstart", "pointerdown", "keydown"];
    const onInput = () => stopRestoring();
    stopRestoring = () => {
      watcher.disconnect();
      clearTimeout(timer);
      for (const name of input) window.removeEventListener(name, onInput);
      stopRestoring = () => {};
    };
    for (const name of input) window.addEventListener(name, onInput, { passive: true });
    scroll();
    watcher.observe(main);
    const target = place.focus && focusables()[place.focus.index];
    if (target && target.textContent === place.focus!.text) target.focus({ preventScroll: true });
    else focusHeading();
  }

  function onScroll(): void {
    seen.page = window.scrollY;
    seen.main = main.scrollTop;
  }

  function showView(): void {
    const { view } = app.store.get();
    if (destroyed || view === current) return;
    const first = current === null;
    stopRestoring();
    if (!first) rememberPlace();
    const place = enterHistory();
    current = view;
    app.pause();
    root.dataset.view = view;
    root.toggleAttribute("data-live", VIEWS[view].live);
    document.title = VIEWS[view].title;
    markCurrent(view);
    mountView(view);
    renderStatus();
    if (first) return;
    window.scrollTo(0, 0);
    main.scrollTop = 0;
    onScroll();
    if (place) restorePlace(place);
    else focusHeading();
  }

  // --------------------------------------------------------------- status

  function reset(): void {
    app.seek(0);
    if (app.engine) app.setSpec(DEFAULT_SPEC);
    else {
      app.store.set({ spec: DEFAULT_SPEC, phase: "loading", error: null });
      void app.start();
    }
  }

  const resetButton = () =>
    el("button", { class: "btn btn-primary", type: "button", onclick: reset }, "Reset the demo");

  function errorCover(reason: string): HTMLElement {
    return el(
      "div",
      { class: "shell-message", role: "alert" },
      el("h1", {}, app.engine ? "This recording could not run" : "The C++ filter did not load"),
      el(
        "p",
        {},
        "There is no run to show yet. Resetting puts back the default recording and tries again. The Evidence page has the published results and does not need the filter. The reason given:",
      ),
      el("pre", { class: "shell-reason" }, reason),
      resetButton(),
    );
  }

  function errorNotice(state: AppState): HTMLElement {
    const lead = !app.engine
      ? "The C++ filter did not load, so nothing here can run live."
      : state.result
        ? "These settings could not be run. You are still looking at the previous run."
        : "These settings could not be run.";
    return el(
      "div",
      { class: "shell-notice shell-notice-bad", role: "alert" },
      el("p", {}, el("strong", {}, "Error. "), lead, " ", el("span", { class: "shell-notice-reason" }, state.error ?? "")),
      resetButton(),
    );
  }

  function webglNotice(): HTMLElement {
    const hide = () => {
      webglHidden = true;
      renderStatus();
      focusHeading();
    };
    return el(
      "div",
      { class: "shell-notice", role: "status" },
      el("p", {}, el("strong", {}, "No 3D view. "), "This browser has WebGL2 turned off or missing. The charts, controls and readouts still work."),
      el("button", { class: "btn", type: "button", onclick: hide }, "Hide"),
    );
  }

  /** The mounted stage has already tried to start WebGL, and says when it could not. */
  const stageFailed = () => main.querySelector(".stage[data-fallback]") !== null;

  /** Shows the loading or error cover, and the notices under the header. */
  function renderStatus(): void {
    const state = app.store.get();
    const failed = state.phase === "error";
    const { live } = VIEWS[state.view];
    const covered = live && state.result === null;
    const hadFocus = notices.contains(document.activeElement) || cover.contains(document.activeElement);
    body.toggleAttribute("data-covered", covered);
    if (covered) cover.replaceChildren(failed ? errorCover(state.error ?? "No reason was given.") : loading);
    const items: HTMLElement[] = [];
    if (failed && !covered) items.push(errorNotice(state));
    if (live && !covered && !webglHidden && stageFailed()) items.push(webglNotice());
    notices.replaceChildren(...items);
    // The button that was pressed may have just gone with its message.
    if (!hadFocus || document.activeElement !== document.body) return;
    if (covered) cover.focus({ preventScroll: true });
    else focusHeading();
  }

  // -------------------------------------------------------------- routing

  function onHashChange(): void {
    const view = viewFromHash();
    if (view) app.store.set({ view, playing: false });
  }

  /** Brings a half hidden tab into the row for someone moving by keyboard. */
  function onNavFocus(event: FocusEvent): void {
    // A press must not move the row, or the click would miss its link.
    if (event.target instanceof HTMLAnchorElement && event.target.matches(":focus-visible")) centre(event.target);
  }

  function onSkip(event: Event): void {
    event.preventDefault();
    focusHeading();
  }

  // Views may also set `view` themselves, so the address follows the store.
  // The swap waits for the store to finish telling its other listeners.
  const stopView = app.store.subscribe((state, previous) => {
    if (state.view === previous.view) return;
    if (viewFromHash() !== state.view) location.hash = state.view;
    queueMicrotask(showView);
  });
  const stopStatus = app.store.subscribe((state, previous) => {
    const same =
      state.phase === previous.phase && state.error === previous.error && (state.result === null) === (previous.result === null);
    // A normal rerun passes through "running" and back; nothing here changes.
    if (!same && (state.phase !== "running" || state.result === null)) renderStatus();
  });
  window.addEventListener("hashchange", onHashChange);
  window.addEventListener("scroll", onScroll, { passive: true });
  main.addEventListener("scroll", onScroll, { passive: true });
  skip.addEventListener("click", onSkip);
  nav.addEventListener("focusin", onNavFocus);

  onHashChange();
  showView();

  return {
    destroy() {
      destroyed = true;
      stopView();
      stopStatus();
      stopRestoring();
      window.removeEventListener("hashchange", onHashChange);
      window.removeEventListener("scroll", onScroll);
      main.removeEventListener("scroll", onScroll);
      nav.removeEventListener("focusin", onNavFocus);
      skip.removeEventListener("click", onSkip);
      unmount();
      notices.replaceChildren();
    },
  };
}
