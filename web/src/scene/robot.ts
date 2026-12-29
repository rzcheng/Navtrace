import { Group, Vector3 } from "three";
import type { MethodId, RunResult } from "../core/contract.ts";
import { DURATION_US, GRID_SIZE, GRID_STEP_US } from "../core/contract.ts";
import { IDENTITY } from "../ui/identity.ts";
import type { FrameContext, LayerOptions, SceneLayer } from "./layer.ts";
import { toScene } from "./layer.ts";
import { reportGps } from "./robot-gps.ts";
import type { GpsState } from "./robot-gps.ts";
import { estimateSections, FONT, Label, robotSections } from "./robot-label.ts";
import type { Placed } from "./robot-label.ts";
import { EstimateMarker } from "./robot-marker.ts";
import { ROBOT_SCALE, RobotModel } from "./robot-model.ts";

export { ROBOT_SCALE };

/** Innermost chevron first. */
const NESTING: readonly MethodId[] = ["gated", "ekf", "dr"];

/** The robot's sign sits this far up the screen, clear of the GPS symbols. */
const ROBOT_LABEL_M = 1.95;
/** Estimate signs sit on the ground this far toward the viewer, in meters. */
const LABEL_REACH_M = 1.6;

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

/**
 * The robot at its true pose, plus a marker for each estimate. Every update
 * starts the pane's list of signs again and adds the ones placed here.
 */
export function createRobots(options: LayerOptions, signs: Placed): SceneLayer {
  const object = new Group();
  const robot = new RobotModel();
  const robotLabel = new Label(60);
  const markers = NESTING.filter((id) => options.methods.includes(id)).map((id, slot) => {
    const marker = new EstimateMarker(id, slot);
    const label = new Label(50 - slot);
    label.draw(estimateSections(IDENTITY[id].name, IDENTITY[id].onTarmac, null));
    return { id, marker, label, verdict: null as GpsState | null };
  });
  object.add(robot.object, robotLabel.sprite);
  for (const { marker, label } of markers) object.add(marker.object, label.sprite);
  object.visible = false;

  let result: RunResult | null = null;
  let wheels: ReturnType<typeof odometer> | null = null;
  let shownGps: GpsState | null = null;
  let disposed = false;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const truthAt = new Vector3();
  const point = new Vector3();
  const screenUp = new Vector3();
  const towardViewer = new Vector3();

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
      signs.length = 0;
      if (!result || !wheels) return;
      camera.updateMatrixWorld();
      camera.matrixWorld.extractBasis(point, screenUp, towardViewer);
      // Either vector can be vertical, but their ground parts never cancel
      // while the camera looks level or down.
      towardViewer.sub(screenUp).setY(0).setLength(LABEL_REACH_M);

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
      robotLabel.sprite.visible = showTruth;
      const gps = reportGps(result, state.followed, options.methods, state.visible, timeS);
      if (showTruth) {
        robot.object.position.copy(truthAt);
        // Scene y is up and scene z is south, so yaw keeps its sign.
        robot.object.rotation.y = mixAngle(truth.yaw);
        robot.roll(mix(wheels.distance), mix(wheels.heading));

        robot.showGps(gps.robot, timeS, !reducedMotion.matches, camera);
        if (gps.robot.state !== shownGps) {
          shownGps = gps.robot.state;
          robotLabel.draw(robotSections(IDENTITY.truth.name, shownGps));
        }
        point.copy(truthAt).addScaledVector(screenUp, ROBOT_LABEL_M);
        point.y += 0.55;
        robotLabel.place(point, "above", 4, frame, signs);
      }

      // The followed estimate keeps its sign when several crowd together.
      const ordered = [...markers].sort((a, b) => Number(b.id === state.followed) - Number(a.id === state.followed));
      for (const [rank, each] of ordered.entries()) {
        const { id, marker, label } = each;
        const { run } = result.methods[id];
        const [x, y, yaw] = [mix(run.px), mix(run.py), mixAngle(run.yaw)];
        const visible = state.visible[id] && Number.isFinite(x + y + yaw);
        marker.object.visible = visible;
        label.sprite.visible = visible;
        label.sprite.renderOrder = 50 - rank;
        if (!visible) continue;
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
        const { position } = marker.object;
        label.place(point.copy(position).add(towardViewer), "below", 4, frame, signs);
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
