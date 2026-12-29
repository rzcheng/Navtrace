import "../styles/legend.css";
import type { App, Mounted } from "../core/app.ts";
import type { CameraMode, PathId } from "../core/contract.ts";
import { ROBOT_SCALE } from "../scene/robot.ts";
import { el, svg } from "./dom.ts";
import { IDENTITY } from "./identity.ts";
import { pathKey } from "./readouts.ts";

const PATHS: readonly PathId[] = ["truth", "dr", "ekf", "gated"];
const CAMERAS: readonly { mode: CameraMode; name: string; hint: string }[] = [
  { mode: "orbit", name: "Orbit", hint: "Look around freely" },
  { mode: "chase", name: "Chase", hint: "Drive behind the followed path" },
  { mode: "top", name: "Top", hint: "Look straight down" },
];
/**
 * Roomy windows get the full list. Smaller ones start with a single row of keys
 * that opens downward, so the track stays in view.
 */
const ROOMY = "(min-width: 900px) and (min-height: 760px)";

let instances = 0;

/**
 * Path legend that doubles as visibility and camera controls. startOpen false
 * keeps it to one row until someone opens it, for stages with little free room.
 */
export function mountLegend(root: HTMLElement, app: App, { startOpen = true } = {}): Mounted {
  const { store } = app;
  const group = `legend-${++instances}`;
  const stops: (() => void)[] = [];

  /** Keeps aria-pressed in step with the store. */
  const press = (button: HTMLButtonElement, pressed: (state: ReturnType<typeof store.get>) => boolean) => {
    stops.push(store.watch(pressed, (on) => button.setAttribute("aria-pressed", String(on))));
    return button;
  };

  const paths = PATHS.map((id) => {
    const { name, short, onTarmac } = IDENTITY[id];
    const show = press(
      el(
        "button",
        {
          class: "legend-toggle",
          type: "button",
          // The spoken name must contain the short form shown on small windows.
          "aria-label": name.includes(short) ? `Show ${name}` : `Show ${name}, ${short}`,
          onclick: () => {
            const { visible } = store.get();
            store.set({ visible: { ...visible, [id]: !visible[id] } });
          },
        },
        pathKey(id, onTarmac),
        el("span", { class: "legend-long" }, name),
        el("span", { class: "legend-short" }, short),
      ),
      (s) => s.visible[id],
    );
    const radio = el("input", {
      type: "radio",
      name: group,
      "aria-label": `Follow ${name}`,
      // Following a hidden path would leave nothing to look at.
      onchange: () => store.set({ followed: id, visible: { ...store.get().visible, [id]: true } }),
    });
    const row = el("li", { class: "legend-path" }, show, el("label", { class: "legend-follow" }, radio, el("span", { class: "legend-follow-text", "aria-hidden": "true" }, "Follow")));
    stops.push(
      store.watch(
        (s) => s.followed === id,
        (on) => {
          radio.checked = on;
          row.toggleAttribute("data-followed", on);
        },
      ),
    );
    return row;
  });

  const mark = (shape: SVGElement) =>
    svg("svg", { class: "legend-mark", viewBox: "0 0 24 14", width: 24, height: 14, "aria-hidden": "true" }, shape);
  const overlay = (name: string, shape: SVGElement, key: "showEllipses" | "showGps") =>
    press(
      el(
        "button",
        { class: "legend-toggle", type: "button", onclick: () => store.set({ [key]: !store.get()[key] }) },
        mark(shape),
        name,
      ),
      (s) => s[key],
    );
  const ellipses = overlay("95% ellipses", svg("ellipse", { cx: 12, cy: 7, rx: 10.5, ry: 5.5 }), "showEllipses");
  // The marks on the track: a ring with a dot is accepted, a cross is rejected.
  const gps = overlay(
    "GPS fixes",
    svg(
      "g",
      {},
      svg("circle", { cx: 6, cy: 7, r: 4.5, "stroke-width": 1.8 }),
      svg("circle", { cx: 6, cy: 7, r: 0.8 }),
      svg("path", { d: "M15 3l8 8M23 3l-8 8" }),
    ),
    "showGps",
  );

  const cameras = CAMERAS.map(({ mode, name, hint }) =>
    press(
      el(
        "button",
        // Picking a view also releases a spot the page had framed.
        { class: "legend-camera", type: "button", title: hint, onclick: () => store.set({ camera: mode, focus: null }) },
        name,
      ),
      (s) => s.camera === mode,
    ),
  );

  const more = el(
    "div",
    { class: "legend-more", id: `${group}-more` },
    el("div", { class: "legend-overlays", role: "group", "aria-label": "Marks on the track" }, ellipses, gps),
    el("div", { class: "legend-cameras", role: "group", "aria-label": "Camera" }, ...cameras),
  );
  const expand = el("button", { class: "legend-expand", type: "button", "aria-controls": `${group}-more` });
  const panel = el(
    "section",
    { class: "legend", "aria-label": "Legend and view" },
    el(
      "div",
      { class: "legend-head" },
      el("span", { class: "legend-column", "aria-hidden": "true" }, "Show"),
      el("span", { class: "legend-column", "aria-hidden": "true" }, "Follow"),
    ),
    el("ul", { class: "legend-paths" }, ...paths),
    more,
    (ROBOT_SCALE as number) !== 1 && el("p", { class: "legend-note" }, `Robot drawn at ${ROBOT_SCALE} times life size.`),
    expand,
  );

  const roomy = window.matchMedia(ROOMY);
  let open = false;
  const setOpen = (next: boolean) => {
    open = next;
    panel.dataset.layout = !open ? "closed" : roomy.matches ? "list" : "row";
    more.hidden = !open;
    expand.setAttribute("aria-expanded", String(open));
    expand.setAttribute("aria-label", open ? "Show fewer view options" : "Show all view options");
    expand.textContent = open ? "Less" : "View";
  };
  expand.addEventListener("click", () => setOpen(!open));
  const onResize = () => setOpen(roomy.matches && (startOpen || open));
  roomy.addEventListener("change", onResize);
  setOpen(roomy.matches && startOpen);

  root.append(panel);

  return {
    destroy() {
      for (const stop of stops) stop();
      roomy.removeEventListener("change", onResize);
      panel.remove();
    },
  };
}
