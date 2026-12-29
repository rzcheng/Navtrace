import type { CameraRig } from "./camera-rig.ts";

const TURN_PER_PX = 0.0055;
const KEY_TURN = 0.12;
const KEY_ZOOM = 0.16;

type Point = readonly [number, number];

interface Options {
  rig: CameraRig;
  /** Pointer position in CSS pixels right of and below its pane's center. */
  locate(clientX: number, clientY: number): Point;
  /** Dragging moves the map instead of turning it. */
  dragPans(): boolean;
  changed(): void;
}

/** Whether this element sits in something that scrolls up and down. */
function pageScrolls(node: HTMLElement): boolean {
  const root = document.scrollingElement;
  if (root && root.scrollHeight > root.clientHeight + 1) return true;
  for (let at = node.parentElement; at && at !== root && at !== document.body; at = at.parentElement) {
    if (at.scrollHeight > at.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(at).overflowY)) return true;
  }
  return false;
}

/**
 * Pointer, wheel and keyboard control of the shared camera.
 *
 * Mouse: drag turns, right button or Shift drag moves, wheel zooms, double
 * click resets. Touch: one finger turns, two fingers move and zoom. Where the
 * page itself scrolls, a vertical swipe and a plain wheel still scroll it; the
 * wheel zooms once the stage has been clicked, or with Ctrl.
 */
export function attachCameraInput(canvas: HTMLCanvasElement, options: Options): { destroy(): void } {
  const { rig, locate, dragPans, changed } = options;
  const abort = new AbortController();
  const { signal } = abort;
  const pointers = new Map<number, { at: Point; client: Point; pan: boolean }>();

  const readScrolling = () => {
    const action = pageScrolls(canvas) ? "pan-y" : "none";
    if (canvas.style.touchAction !== action) canvas.style.touchAction = action;
  };
  // The page can start to scroll while the stage keeps its size, for example
  // when the loading cover lifts, so watch everything the stage sits in.
  const surroundings = new ResizeObserver(readScrolling);
  for (let at = canvas.parentElement; at; at = at.parentElement) surroundings.observe(at);

  const release = (event: PointerEvent) => {
    if (pointers.delete(event.pointerId) && pointers.size === 0) canvas.classList.remove("stage-dragging");
  };

  canvas.addEventListener(
    "pointerdown",
    (event) => {
      if (event.pointerType === "mouse" && event.button > 2) return;
      // The middle button would otherwise start the browser's own scrolling.
      if (event.button === 1) event.preventDefault();
      if (pointers.size >= 2) return;
      canvas.setPointerCapture(event.pointerId);
      canvas.classList.add("stage-dragging");
      pointers.set(event.pointerId, {
        at: locate(event.clientX, event.clientY),
        client: [event.clientX, event.clientY],
        pan: event.button !== 0 || event.shiftKey || event.ctrlKey || event.metaKey,
      });
    },
    { signal },
  );

  canvas.addEventListener(
    "pointermove",
    (event) => {
      const held = pointers.get(event.pointerId);
      if (!held) return;
      const [dx, dy] = [event.clientX - held.client[0], event.clientY - held.client[1]];
      if (dx === 0 && dy === 0) return;
      const from = held.at;
      // Relative to where the drag began, so crossing into another pane is fine.
      const to: Point = [from[0] + dx, from[1] + dy];
      const other = [...pointers.entries()].find(([id]) => id !== event.pointerId)?.[1];
      held.at = to;
      held.client = [event.clientX, event.clientY];

      if (other) {
        const spread = (p: Point) => Math.max(20, Math.hypot(p[0] - other.at[0], p[1] - other.at[1]));
        const middle = (p: Point): Point => [(p[0] + other.at[0]) / 2, (p[1] + other.at[1]) / 2];
        rig.edit({ zoom: Math.log(spread(from) / spread(to)), pan: { from: middle(from), to: middle(to) } });
      } else if (held.pan || dragPans()) {
        rig.edit({ pan: { from, to } });
      } else {
        rig.edit({ turn: -dx * TURN_PER_PX, tilt: -dy * TURN_PER_PX });
      }
      changed();
    },
    { signal },
  );
  canvas.addEventListener("pointerup", release, { signal });
  canvas.addEventListener("pointercancel", release, { signal });
  canvas.addEventListener("lostpointercapture", release, { signal });
  canvas.addEventListener("contextmenu", (event) => event.preventDefault(), { signal });

  canvas.addEventListener(
    "wheel",
    (event) => {
      if (!event.ctrlKey && document.activeElement !== canvas && pageScrolls(canvas)) return;
      event.preventDefault();
      const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1);
      // Trackpad pinches arrive as Ctrl + wheel with much smaller steps.
      const zoom = Math.min(0.35, Math.max(-0.35, pixels * (event.ctrlKey ? 0.01 : 0.0016)));
      rig.edit({ zoom, at: locate(event.clientX, event.clientY), soft: true });
      changed();
    },
    { signal, passive: false },
  );

  const reset = () => {
    rig.reset();
    changed();
  };
  canvas.addEventListener("dblclick", reset, { signal });

  canvas.addEventListener(
    "keydown",
    (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const arrows: Record<string, Point> = {
        ArrowLeft: [-1, 0],
        ArrowRight: [1, 0],
        ArrowUp: [0, -1],
        ArrowDown: [0, 1],
      };
      const arrow = arrows[event.key];
      if (arrow) {
        const [x, y] = arrow;
        if (event.shiftKey || dragPans()) rig.edit({ pan: { from: [40 * x, 40 * y], to: [0, 0] }, soft: true });
        else rig.edit({ turn: KEY_TURN * x, tilt: KEY_TURN * y, soft: true });
      } else if (event.key === "+" || event.key === "=") rig.edit({ zoom: -KEY_ZOOM, soft: true });
      else if (event.key === "-" || event.key === "_") rig.edit({ zoom: KEY_ZOOM, soft: true });
      else if (event.key === "0" || event.key === "Home") rig.reset();
      else return;
      // These keys also move the timeline when the stage is not focused.
      event.preventDefault();
      event.stopPropagation();
      changed();
    },
    { signal },
  );

  readScrolling();
  return {
    destroy() {
      abort.abort();
      surroundings.disconnect();
    },
  };
}
