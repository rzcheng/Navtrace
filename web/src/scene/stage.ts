import "../styles/stage.css";
import { Group, PCFShadowMap, PerspectiveCamera, Scene, Vector3, WebGLRenderer } from "three";
import type { App, Mounted } from "../core/app.ts";
import type { MethodId, RunResult } from "../core/contract.ts";
import { GRID_SIZE } from "../core/contract.ts";
import { el } from "../ui/dom.ts";
import { IDENTITY } from "../ui/identity.ts";
import { attachCameraInput } from "./camera-input.ts";
import { cameraPosition, FOV, lensFor } from "./camera-pose.ts";
import type { Insets, Lens, Pose } from "./camera-pose.ts";
import { CameraRig } from "./camera-rig.ts";
import { createEllipses } from "./ellipses.ts";
import { createEnvironment } from "./environment.ts";
import { createFixes } from "./fixes.ts";
import type { FrameContext, SceneLayer } from "./layer.ts";
import { toScene } from "./layer.ts";
import { createPaths } from "./paths.ts";
import { createRobots } from "./robot.ts";
import type { Board } from "./sign-layout.ts";

export interface PaneSpec {
  id: string;
  /** Shown in the pane corner. Empty for a single full-size pane. */
  label: string;
  methods: readonly MethodId[];
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** White line between panes, in CSS pixels. */
const GAP = 4;
/** Shape of the action, used to pick rows or columns. */
const ACTION_ASPECT = 1.9;
/** Layers may ease for this long after a change that is not just time. */
const SETTLE_S = 0.35;
const SIDES = ["left", "right", "top", "bottom"] as const;

/** A shorter pane has no room for the track under its sign, in CSS pixels. */
const MIN_PANE_PX = 160;

/** Splits the stage into equal panes, whichever way draws the track largest. */
export function layoutPanes(count: number, width: number, height: number): Rect[] {
  let best = { scale: -1, columns: 1 };
  for (let columns = 1; columns <= count; columns++) {
    if (count % columns !== 0) continue;
    const w = (width - GAP * (columns - 1)) / columns;
    const rows = count / columns;
    const h = (height - GAP * (rows - 1)) / rows;
    // Too short is worse than any narrow pane, but still better than nothing.
    const scale = Math.min(w / ACTION_ASPECT, h) * (h < MIN_PANE_PX ? 1e-3 : 1);
    if (scale > best.scale) best = { scale, columns };
  }
  const rows = count / best.columns;
  const w = Math.max(1, (width - GAP * (best.columns - 1)) / best.columns);
  const h = Math.max(1, (height - GAP * (rows - 1)) / rows);
  return Array.from({ length: count }, (_, i) => ({
    x: (i % best.columns) * (w + GAP),
    y: Math.floor(i / best.columns) * (h + GAP),
    width: w,
    height: h,
  }));
}

function placeCamera(camera: PerspectiveCamera, pose: Pose, width: number, height: number): void {
  const [x, y, h] = cameraPosition(pose);
  camera.position.set(...toScene(x, y, h));
  // An unturned three.js camera looks north, which is azimuth -90 degrees here.
  camera.rotation.set(pose.polar - Math.PI / 2, pose.azimuth + Math.PI / 2, 0, "YXZ");
  camera.aspect = width / height;
  camera.near = Math.min(3, Math.max(0.2, 0.25 * h));
  // Slides the picture so the target sits in the middle of the free area.
  camera.setViewOffset(width, height, -pose.shiftX, -pose.shiftY, width, height);
  camera.updateMatrixWorld();
}

function labelFor(pane: PaneSpec): HTMLElement {
  const key = (id: MethodId) =>
    el("span", { class: "key", style: { "--c": IDENTITY[id].onPaper }, "aria-hidden": "true" });
  const only = pane.methods.length === 1 ? pane.methods[0]! : null;
  return el(
    "li",
    { class: "stage-label" },
    el("span", { class: "stage-key" }, only && key(only), pane.label),
    ...(only
      ? []
      : pane.methods.map((id) => el("span", { class: "stage-key stage-key-extra" }, key(id), IDENTITY[id].name))),
  );
}

/**
 * Renders one or more synchronized panes into a single WebGL canvas.
 *
 * A view can set --stage-inset-left/right/top/bottom (in px) on root for
 * panels that cover the stage; framing then uses what is left. Nothing is
 * drawn while nothing changes. root.dataset.frame counts drawn frames,
 * .drawCalls is the count for the last one, and .ready turns "true" after the
 * first frame that shows a run.
 */
export function createStage(root: HTMLElement, app: App, options: { panes: readonly PaneSpec[] }): Mounted {
  const { panes } = options;
  root.classList.add("stage");
  root.dataset.panes = String(panes.length);

  const canvas = el("canvas", {
    class: "stage-canvas",
    tabindex: "0",
    role: "application",
    "aria-label":
      "3D view of the test track. Arrow keys turn the camera, with Shift they move it. Plus and minus zoom, 0 resets the view.",
  });
  const labels = el("ul", { class: "stage-labels" });
  const paneLabels = panes.map((pane) => (pane.label ? labelFor(pane) : null));
  labels.append(...paneLabels.filter((node) => node !== null));
  const messageTitle = el("p", { class: "stage-message-title" });
  const messageText = el("p");
  const message = el("div", { class: "stage-message", role: "status", hidden: true }, messageTitle, messageText);
  const parts = [canvas, labels, message];
  // First in the stage, so a view's own overlays stay on top.
  root.prepend(...parts);

  const say = (title: string, text: string) => {
    messageTitle.textContent = title;
    messageText.textContent = text;
    message.hidden = false;
  };
  const cleanRoot = () => {
    for (const part of parts) part.remove();
    root.classList.remove("stage");
    for (const name of ["panes", "frame", "ready", "drawCalls", "fallback"]) delete root.dataset[name];
  };

  const renderer = createRenderer(canvas);
  if (!renderer) {
    canvas.remove();
    root.dataset.fallback = "true";
    say(
      "The 3D view cannot start here",
      "It needs WebGL 2, which this browser did not provide. The filter still runs, and the timeline and readouts still work.",
    );
    return { destroy: cleanRoot };
  }

  // -------------------------------------------------------------- scene
  // One scene, with one group per pane that is shown only while that pane is
  // drawn. The ground, sky, lights and shadow map are then shared as they are.
  const scene = new Scene();
  const camera = new PerspectiveCamera((FOV * 180) / Math.PI, 1, 0.2, 1100);
  const allMethods = [...new Set(panes.flatMap((pane) => pane.methods))];
  const environment = createEnvironment({ methods: allMethods });
  scene.add(environment.object);
  const views = panes.map((pane) => {
    const group = new Group();
    const only = { methods: pane.methods };
    // The robots place their signs first, and the GPS signs keep clear of them.
    const board: Board = { markers: [], signs: [] };
    const layers: SceneLayer[] = [
      createPaths(only),
      createEllipses(only),
      createRobots(only, board),
      createFixes(only, board),
    ];
    group.add(...layers.map((layer) => layer.object));
    scene.add(group);
    return { group, layers };
  });
  const layers = [environment, ...views.flatMap((view) => view.layers)];

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const rig = new CameraRig(panes.map((pane) => pane.methods), () => reducedMotion.matches);

  let rects: Rect[] = [];
  let insets: Insets = { left: 0, right: 0, top: 0, bottom: 0 };
  let lens: Lens = lensFor(1, 1, insets);
  let resized = true;
  let sceneChanged = true;
  let settleS = 0;
  let shownResult: RunResult | null = null;
  let frames = 0;
  let request = 0;
  let lastMs = 0;
  let onScreen = true;
  let lost = false;
  const robotAt = new Vector3();

  // ------------------------------------------------------------- layout

  /** Reads the insets a view sets for its panels. */
  function readInsets(): void {
    const style = getComputedStyle(root);
    const raw = SIDES.map((side) => Math.max(0, parseFloat(style.getPropertyValue(`--stage-inset-${side}`)) || 0));
    const [left, right, top, bottom] = raw as [number, number, number, number];
    const { clientWidth: width, clientHeight: height } = root;
    // How much each inset covers of a pane. Panes share one camera, so the
    // largest cover on each side applies to all of them.
    const next = { left: 0, right: 0, top: 0, bottom: 0 };
    for (const [i, rect] of rects.entries()) {
      const cover = {
        left: left - rect.x,
        right: rect.x + rect.width - (width - right),
        top: top - rect.y,
        bottom: rect.y + rect.height - (height - bottom),
      };
      for (const side of SIDES) next[side] = Math.max(next[side], cover[side]);
      const label = paneLabels[i];
      if (label) {
        label.style.left = `${rect.x + 12 + Math.max(0, cover.left)}px`;
        label.style.top = `${rect.y + 12 + Math.max(0, cover.top)}px`;
        label.style.maxWidth = `${rect.width - 24}px`;
      }
    }
    if (!resized && SIDES.every((side) => next[side] === insets[side])) return;
    insets = next;
    lens = lensFor(rects[0]!.width, rects[0]!.height, insets);
  }

  function resize(): void {
    const { clientWidth: width, clientHeight: height } = root;
    if (width === 0 || height === 0) return;
    renderer!.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer!.setSize(width, height, false);
    rects = layoutPanes(panes.length, width, height);
    resized = true;
    readInsets();
    // Resizing clears the canvas, so draw again before the browser paints.
    cancelAnimationFrame(request);
    request = 0;
    draw(performance.now());
  }

  // ------------------------------------------------------------- frames

  function invalidate(): void {
    if (request === 0 && onScreen && !lost && rects.length > 0) request = requestAnimationFrame(draw);
  }

  function draw(now: number): void {
    request = 0;
    if (lost || !onScreen || rects.length === 0) return;
    // After a pause there is no sensible frame time, so assume a normal one.
    const gap = (now - lastMs) / 1000;
    const dt = gap > 0 && gap < 0.25 ? gap : 1 / 60;
    lastMs = now;

    const state = app.store.get();
    if (state.result !== shownResult) {
      shownResult = state.result;
      for (const layer of layers) layer.setResult(shownResult);
      sceneChanged = true;
    }
    const { width, height } = rects[0]!;
    placeCamera(camera, rig.update(state, lens, dt, resized), width, height);
    resized = false;

    const index = Math.min(GRID_SIZE - 1, Math.max(0, Math.floor(state.timeS * 100 + 1e-6)));
    const frame: FrameContext = { state, timeS: state.timeS, index, dt, camera, width, height, insets };
    const truth = shownResult?.recording.truth;
    // Only the real robot casts a moving shadow.
    environment.placeSun(robotAt.set(...toScene(truth?.px[index] ?? 0, truth?.py[index] ?? 0)));
    environment.update(frame);

    // The gaps between panes stay white, like a painted line.
    renderer!.info.reset();
    renderer!.setScissorTest(false);
    if (rects.length > 1) {
      // Drawing a scene leaves its background as the clear color.
      renderer!.setClearColor(0xffffff, 1);
      renderer!.clear();
    }
    renderer!.setScissorTest(true);
    // The robot and sun are the same in every pane, so one shadow pass does.
    if (sceneChanged) renderer!.shadowMap.needsUpdate = true;
    for (const [i, view] of views.entries()) {
      for (const other of views) other.group.visible = other === view;
      for (const layer of view.layers) layer.update(frame);
      const rect = rects[i]!;
      const bottom = root.clientHeight - rect.y - rect.height;
      renderer!.setViewport(rect.x, bottom, rect.width, rect.height);
      renderer!.setScissor(rect.x, bottom, rect.width, rect.height);
      renderer!.render(scene, camera);
    }
    sceneChanged = false;

    root.dataset.frame = String(++frames);
    root.dataset.drawCalls = String(renderer!.info.render.calls);
    if (shownResult && root.dataset.ready !== "true") root.dataset.ready = "true";

    settleS -= dt;
    if (rig.moving || settleS > 0) invalidate();
  }

  // ------------------------------------------------------------- events

  const locate = (clientX: number, clientY: number): [number, number] => {
    const box = canvas.getBoundingClientRect();
    const [x, y] = [clientX - box.left, clientY - box.top];
    const rect =
      rects.find((r) => x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height) ?? rects[0]!;
    return [x - rect.x - rect.width / 2, y - rect.y - rect.height / 2];
  };
  const input = attachCameraInput(canvas, {
    rig,
    locate,
    dragPans: () => app.store.get().camera === "top",
    changed: invalidate,
  });

  const redrawAll = () => {
    sceneChanged = true;
    invalidate();
  };
  const unsubscribe = app.store.subscribe((state, previous) => {
    sceneChanged = true;
    const timeOnly = (Object.keys(state) as (keyof typeof state)[]).every(
      (key) => key === "timeS" || state[key] === previous[key],
    );
    if (!timeOnly) {
      settleS = SETTLE_S;
      readInsetsLater();
    }
    invalidate();
  });

  // A panel may open in response to the same change, so look once it has.
  let insetCheck = 0;
  const readInsetsLater = () => {
    cancelAnimationFrame(insetCheck);
    insetCheck = requestAnimationFrame(() => {
      if (rects.length === 0) return;
      readInsets();
      invalidate();
    });
  };
  const styleObserver = new MutationObserver(readInsetsLater);
  styleObserver.observe(root, { attributes: true, attributeFilter: ["style", "class"] });
  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(root);
  const screenObserver = new IntersectionObserver(([entry]) => {
    onScreen = entry!.isIntersecting;
    if (onScreen) invalidate();
    else {
      cancelAnimationFrame(request);
      request = 0;
    }
  });
  screenObserver.observe(root);

  const onLost = (event: Event) => {
    // Without this the browser never offers the context back.
    event.preventDefault();
    lost = true;
    cancelAnimationFrame(request);
    request = 0;
    say(
      "The 3D view stopped",
      "The browser took back its graphics memory. The view returns by itself when the browser allows it; otherwise reload the page.",
    );
  };
  const onRestored = () => {
    lost = false;
    message.hidden = true;
    redrawAll();
  };
  canvas.addEventListener("webglcontextlost", onLost);
  canvas.addEventListener("webglcontextrestored", onRestored);
  // Layers draw signs with the web font and repaint them when it arrives.
  document.fonts.addEventListener("loadingdone", redrawAll);

  return {
    destroy() {
      cancelAnimationFrame(request);
      cancelAnimationFrame(insetCheck);
      onScreen = false;
      unsubscribe();
      input.destroy();
      styleObserver.disconnect();
      resizeObserver.disconnect();
      screenObserver.disconnect();
      canvas.removeEventListener("webglcontextlost", onLost);
      canvas.removeEventListener("webglcontextrestored", onRestored);
      document.fonts.removeEventListener("loadingdone", redrawAll);
      for (const layer of layers) {
        layer.dispose();
        layer.object.removeFromParent();
      }
      renderer.dispose();
      // Browsers allow only a few live contexts, so give this one back now.
      renderer.forceContextLoss();
      cleanRoot();
    },
  };
}

/** Null when the browser has no WebGL 2 or refuses to start it. */
function createRenderer(canvas: HTMLCanvasElement): WebGLRenderer | null {
  try {
    const context = canvas.getContext("webgl2", { alpha: false, antialias: true, depth: true, stencil: false });
    if (!context) return null;
    // No tone mapping (the default), so path colors reach the screen unchanged.
    const renderer = new WebGLRenderer({ canvas, context, antialias: true });
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = PCFShadowMap;
    renderer.shadowMap.autoUpdate = false;
    renderer.info.autoReset = false;
    return renderer;
  } catch {
    return null;
  }
}
