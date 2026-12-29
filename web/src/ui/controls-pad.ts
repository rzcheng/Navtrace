import type { Mounted } from "../core/app.ts";
import { describeOffset } from "./controls-model.ts";
import { el, svg } from "./dom.ts";

export interface OffsetPad extends Mounted {
  node: HTMLElement;
  set(dx: number, dy: number): void;
  /** A small copy of the pad that turns with it, for the buttons that use its shift. */
  mark(): SVGElement;
}

/** Distance from the centre to the outer ring, in meters and drawing units. */
const RANGE_M = 20;
const RADIUS = 50;
const SNAP_M = 0.5;
const UNITS_PER_M = RADIUS / RANGE_M;

/** Drag from the true position to where GPS should report it. North is up. */
export function offsetPad(onChange: (dx: number, dy: number) => void): OffsetPad {
  let dx = 0;
  let dy = 0;
  let pointerId: number | null = null;

  const line = svg("line", { class: "controls-pad-line", x1: 0, y1: 0 });
  const marks: { line: SVGElement; tip: SVGElement }[] = [];
  const handle = svg("circle", { class: "controls-pad-handle", r: 7 });
  const letter = (text: string, x: number, y: number) =>
    svg("text", { class: "controls-pad-letter", x, y, "text-anchor": "middle", "dominant-baseline": "central" }, text);
  const drawing = svg(
    "svg",
    { viewBox: "-66 -66 132 132", "aria-hidden": "true" },
    svg("circle", { class: "controls-pad-ring", r: RADIUS }),
    svg("circle", { class: "controls-pad-ring controls-pad-inner", r: RADIUS / 2 }),
    svg("path", { class: "controls-pad-axis", d: `M${-RADIUS} 0H${RADIUS}M0 ${-RADIUS}V${RADIUS}` }),
    letter("N", 0, -57.5),
    letter("E", 58, 1),
    letter("S", 0, 59),
    letter("W", -58, 1),
    line,
    svg("circle", { class: "controls-pad-truth", r: 3.5 }),
    handle,
  );
  const node = el(
    "div",
    {
      class: "controls-pad",
      role: "slider",
      tabindex: 0,
      "aria-label": "GPS shift. Arrow keys move it, with Shift for bigger steps",
      "aria-valuemin": 0,
      "aria-valuemax": 142,
    },
    drawing,
  );

  function draw(): void {
    // Larger typed values keep their direction and stop at the outer ring.
    const scale = UNITS_PER_M * Math.min(1, RANGE_M / Math.max(RANGE_M, Math.hypot(dx, dy)));
    const x = dx * scale;
    const y = -dy * scale;
    line.setAttribute("x2", String(x));
    line.setAttribute("y2", String(y));
    handle.setAttribute("cx", String(x));
    handle.setAttribute("cy", String(y));
    for (const mark of marks) {
      mark.line.setAttribute("x2", String(x));
      mark.line.setAttribute("y2", String(y));
      mark.tip.setAttribute("cx", String(x));
      mark.tip.setAttribute("cy", String(y));
    }
    node.setAttribute("aria-valuenow", Math.hypot(dx, dy).toFixed(1));
    node.setAttribute("aria-valuetext", describeOffset(dx, dy));
  }

  function move(nextX: number, nextY: number): void {
    const size = Math.hypot(nextX, nextY);
    const limit = size > RANGE_M ? RANGE_M / size : 1;
    // "+ 0" turns -0 into 0, which would otherwise be printed as "-0".
    const snap = (value: number) => Math.trunc((value * limit) / SNAP_M + Math.sign(value) * 0.5) * SNAP_M + 0;
    dx = snap(nextX);
    dy = snap(nextY);
    draw();
    onChange(dx, dy);
  }

  function follow(event: PointerEvent): void {
    const box = node.getBoundingClientRect();
    const metersPerPx = 132 / box.width / UNITS_PER_M;
    move(
      (event.clientX - box.left - box.width / 2) * metersPerPx,
      -(event.clientY - box.top - box.height / 2) * metersPerPx,
    );
  }

  node.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || pointerId !== null) return;
    pointerId = event.pointerId;
    node.setPointerCapture(pointerId);
    follow(event);
  });
  node.addEventListener("pointermove", (event) => {
    if (event.pointerId === pointerId) follow(event);
  });
  const release = (event: PointerEvent) => {
    if (event.pointerId === pointerId) pointerId = null;
  };
  node.addEventListener("pointerup", release);
  node.addEventListener("pointercancel", release);
  node.addEventListener("lostpointercapture", release);
  node.addEventListener("keydown", (event) => {
    const step = event.shiftKey ? 2 : SNAP_M;
    const moves: Record<string, [number, number]> = {
      ArrowRight: [step, 0],
      ArrowLeft: [-step, 0],
      ArrowUp: [0, step],
      ArrowDown: [0, -step],
    };
    const by = moves[event.key];
    if (!by || event.ctrlKey || event.metaKey || event.altKey) return;
    event.preventDefault();
    move(dx + by[0], dy + by[1]);
  });
  draw();

  return {
    node,
    set(nextX, nextY) {
      dx = nextX;
      dy = nextY;
      draw();
    },
    mark() {
      const mark = {
        line: svg("line", { class: "controls-pad-line", x1: 0, y1: 0 }),
        tip: svg("circle", { class: "controls-pad-handle", r: 14 }),
      };
      marks.push(mark);
      draw();
      return svg(
        "svg",
        { class: "controls-pad-mark", viewBox: "-68 -68 136 136", width: 32, height: 32, "aria-hidden": "true" },
        svg("circle", { class: "controls-pad-face", r: 68 }),
        mark.line,
        svg("circle", { class: "controls-pad-truth", r: 9 }),
        mark.tip,
      );
    },
    destroy: () => node.remove(),
  };
}
