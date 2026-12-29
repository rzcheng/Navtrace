import { Group, Vector3 } from "three";
import type { Object3D } from "three";
import type { MethodId, RunResult } from "../core/contract.ts";
import { DURATION_US, GRID_SIZE, GRID_STEP_US } from "../core/contract.ts";
import { IDENTITY } from "../ui/identity.ts";
import type { FrameContext, LayerOptions, SceneLayer } from "./layer.ts";
import { toScene } from "./layer.ts";
import { reportGps } from "./robot-gps.ts";
import type { GpsState } from "./robot-gps.ts";
import { estimateSections, FONT, Label, labelFrame, robotSections, toPane } from "./robot-label.ts";
import { EstimateMarker, ROBOT_POINTS, ROBOT_TOP } from "./robot-marker.ts";
import { ROBOT_SCALE, RobotModel } from "./robot-model.ts";
import type { Board, Box } from "./sign-layout.ts";

export { ROBOT_SCALE };

/** Innermost chevron first. */
const NESTING: readonly MethodId[] = ["gated", "ekf", "dr"];

/**
 * An estimate drawn closer than this to one that is already named goes without
 * a sign, because the markers are nested and the sign would point at both.
 * Two distances keep the sign from flickering in between, in CSS pixels.
 */
const TOGETHER_PX = { hide: 20, show: 30 };
/** Signs point at the middle of the body, this far above the ground. */
const BODY_M = 0.5;
const TRUTH_POINTS = [...ROBOT_POINTS, ROBOT_TOP];

const wrap = (angle: number) => angle - 2 * Math.PI * Math.floor((angle + Math.PI) / (2 * Math.PI));

function smoothstep(from: number, to: number, value: number): number {
  const t = Math.min(1, Math.max(0, (value - from) / (to - from)));
  return t * t * (3 - 2 * t);
}

/** Distance driven and heading without wrapping, for rolling the wheels. */
function odometer({ recording: { truth } }: RunResult): { distance: Float64Array; heading: Float64Array } {
  const distance = new Float64Array(GRID_SIZE);
  const heading = new Float64Array(GRID_SIZE);
  heading[0] = truth.yaw[0]!;
  for (let i = 1; i < GRID_SIZE; i++) {
    const meanSpeed = (truth.speed[i - 1]! + truth.speed[i]!) / 2;
    distance[i] = distance[i - 1]! + meanSpeed * (GRID_STEP_US / 1e6);
    heading[i] = heading[i - 1]! + wrap(truth.yaw[i]! - truth.yaw[i - 1]!);
  }
  return { distance, heading };
}

/** The box around an object on screen, or null when it reaches behind the camera. */
function boxOf(object: Object3D, points: readonly Vector3[], frame: FrameContext): Box | null {
  object.updateMatrixWorld();
  const box: Box = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
  for (const point of points) {
    const at = toPane(corner.copy(point).applyMatrix4(object.matrixWorld), frame);
    if (!at) return null;
    box.left = Math.min(box.left, at.x);
    box.right = Math.max(box.right, at.x);
    box.top = Math.min(box.top, at.y);
    box.bottom = Math.max(box.bottom, at.y);
  }
  return box;
}
const corner = new Vector3();

/** Distance between the middles of two boxes. */
const apart = (a: Box, b: Box) =>
  Math.hypot((a.left + a.right - b.left - b.right) / 2, (a.top + a.bottom - b.top - b.bottom) / 2);

/**
 * The robot at its true pose, plus a marker for each estimate. Every update
 * starts the pane's board again and adds the markers and signs drawn here.
 */
export function createRobots(options: LayerOptions, board: Board): SceneLayer {
  const object = new Group();
  const robot = new RobotModel();
  // The model is drawn larger than its own units, so its outline hangs on this.
  const robotPose = new Group();
  const robotLabel = new Label(60);
  const markers = NESTING.filter((id) => options.methods.includes(id)).map((id, slot) => {
    const marker = new EstimateMarker(id, slot);
    const label = new Label(50 - slot);
    label.draw(estimateSections(IDENTITY[id].name, IDENTITY[id].onTarmac, null));
    label.line = IDENTITY[id].onTarmac;
    return { id, marker, label, verdict: null as GpsState | null, box: null as Box | null, named: false };
  });
  object.add(robot.object, robotLabel.object);
  for (const { marker, label } of markers) object.add(marker.object, label.object);
  object.visible = false;

  let result: RunResult | null = null;
  let wheels: ReturnType<typeof odometer> | null = null;
  let shownGps: GpsState | null = null;
  let disposed = false;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const truthAt = new Vector3();
  const point = new Vector3();

  // The signs are drawn on a canvas, so repaint them once Overpass is ready.
  // Without sample text the browser tests a space and fetches every subset.
  document.fonts.load(`700 13px ${FONT}`, "GPS").then(
    () => {
      if (disposed) return;
      if (shownGps) robotLabel.draw();
      for (const { label } of markers) label.draw();
    },
    () => undefined, // The fallback font is already on the signs.
  );

  return {
    object,

    setResult(next) {
      result = next;
      wheels = next ? odometer(next) : null;
      object.visible = next !== null;
    },

    update(frame: FrameContext) {
      const { state, timeS, camera } = frame;
      board.markers.length = board.signs.length = 0;
      if (!result || !wheels) return;
      camera.updateMatrixWorld();

      // Blend neighbouring grid samples so slow playback stays smooth.
      const at = Math.min(DURATION_US, Math.max(0, timeS * 1e6)) / GRID_STEP_US;
      const i = Math.min(GRID_SIZE - 2, Math.floor(at));
      const f = at - i;
      const mix = (values: Float64Array) => values[i]! + f * (values[i + 1]! - values[i]!);
      const mixAngle = (values: Float64Array) => values[i]! + f * wrap(values[i + 1]! - values[i]!);

      const { truth } = result.recording;
      const showTruth = state.visible.truth;
      truthAt.set(...toScene(mix(truth.px), mix(truth.py)));
      robot.object.visible = showTruth;
      const gps = reportGps(result, state.followed, options.methods, state.visible, timeS);
      let truthBox: Box | null = null;
      if (showTruth) {
        robotPose.position.copy(truthAt);
        // Scene y is up and scene z is south, so yaw keeps its sign.
        robotPose.rotation.y = mixAngle(truth.yaw);
        robot.object.position.copy(robotPose.position);
        robot.object.quaternion.copy(robotPose.quaternion);
        robot.roll(mix(wheels.distance), mix(wheels.heading));

        robot.showGps(gps.robot, timeS, !reducedMotion.matches, camera);
        if (gps.robot.state !== shownGps) {
          shownGps = gps.robot.state;
          robotLabel.draw(robotSections(IDENTITY.truth.name, shownGps));
        }
        truthBox = boxOf(robotPose, TRUTH_POINTS, frame);
        if (truthBox) board.markers.push(truthBox);
      }

      for (const each of markers) {
        const { id, marker, label } = each;
        const { run } = result.methods[id];
        const [x, y, yaw] = [mix(run.px), mix(run.py), mixAngle(run.yaw)];
        marker.object.visible = state.visible[id] && Number.isFinite(x + y + yaw);
        each.box = null;
        if (!marker.object.visible) continue;
        const verdict = gps.verdicts.get(id) ?? null;
        if (verdict !== each.verdict) {
          each.verdict = verdict;
          label.draw(estimateSections(IDENTITY[id].name, IDENTITY[id].onTarmac, verdict));
        }
        marker.object.position.set(...toScene(x, y));
        marker.object.rotation.y = yaw;
        // A clear body on top of the real robot is only clutter, so it appears
        // as the estimate moves away from the truth.
        marker.setGhost(showTruth ? smoothstep(0.3, 1.6, marker.object.position.distanceTo(truthAt)) : 1);
        each.box = boxOf(marker.object, marker.outline, frame);
        if (each.box) board.markers.push(each.box);
      }

      // Signs come after every marker is known, the real robot's first and then
      // the followed estimate's, so those get the nearest spots.
      const signs = labelFrame(frame, !reducedMotion.matches);
      if (showTruth) robotLabel.place(point.copy(truthAt).setY(BODY_M), truthBox, "above", signs, board);
      else robotLabel.hide();
      const ordered = [...markers].sort((a, b) => Number(b.id === state.followed) - Number(a.id === state.followed));
      const named: Box[] = [];
      for (const [rank, each] of ordered.entries()) {
        const { marker, label, box } = each;
        if (!marker.object.visible) {
          label.hide();
          each.named = false;
          continue;
        }
        label.order = 50 - rank;
        const reach = each.named ? TOGETHER_PX.hide : TOGETHER_PX.show;
        const shared = box !== null && each.verdict === null && named.some((other) => apart(other, box) < reach);
        if (shared) label.fade(signs);
        each.named = !shared && label.place(point.copy(marker.object.position).setY(BODY_M), box, "below", signs, board);
        if (each.named) named.push(box!);
      }
    },

    dispose() {
      disposed = true;
      object.removeFromParent();
      robot.dispose();
      robotLabel.dispose();
      for (const { marker, label } of markers) {
        marker.dispose();
        label.dispose();
      }
    },
  };
}
