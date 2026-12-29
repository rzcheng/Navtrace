/** Analytical truth, following truth_at in tools/generate_scenario.py. */
import type { Truth } from "../core/contract.ts";
import { DURATION_US, GRID_SIZE, GRID_STEP_US } from "../core/contract.ts";

/** End time (s), forward speed (m/s), yaw rate (rad/s). Boundaries use the new segment. */
export const SEGMENTS: readonly (readonly [number, number, number])[] = [
  [10, 1.5, 0],
  [20, 1.5, 0.12],
  [30, 1.5, 0],
  [45, 1.5, -0.1],
  [60, 1.5, 0],
];

/** Wraps to [-pi, pi) with the same steps as Python's floor-style modulo. */
function wrapAngle(angle: number): number {
  const turn = 2 * Math.PI;
  let rest = (angle + Math.PI) % turn;
  if (rest < 0) rest += turn;
  return rest - Math.PI;
}

/**
 * Exact integration of each constant-speed, constant-yaw-rate segment on the
 * 100 Hz grid. Kept in the same operation order as the Python version, so any
 * difference comes only from the sine and cosine libraries.
 */
export function buildTruth(): Truth {
  const truth: Truth = {
    tUs: new Float64Array(GRID_SIZE),
    px: new Float64Array(GRID_SIZE),
    py: new Float64Array(GRID_SIZE),
    yaw: new Float64Array(GRID_SIZE),
    speed: new Float64Array(GRID_SIZE),
    yawRate: new Float64Array(GRID_SIZE),
  };
  let x = 0;
  let y = 0;
  let yaw = 0;
  let start = 0;
  let i = 0;
  for (const [end, speed, omega] of SEGMENTS) {
    const cos = Math.cos(yaw);
    const sin = Math.sin(yaw);
    const endUs = end * 1e6;
    for (; i < GRID_SIZE; ++i) {
      const tUs = i * GRID_STEP_US;
      if (tUs >= endUs && endUs < DURATION_US) break;
      const dt = tUs / 1e6 - start;
      if (omega === 0) {
        truth.px[i] = x + speed * dt * cos;
        truth.py[i] = y + speed * dt * sin;
      } else {
        truth.px[i] = x + (speed / omega) * (Math.sin(yaw + omega * dt) - sin);
        truth.py[i] = y - (speed / omega) * (Math.cos(yaw + omega * dt) - cos);
      }
      truth.tUs[i] = tUs;
      truth.yaw[i] = wrapAngle(yaw + omega * dt);
      truth.speed[i] = speed;
      truth.yawRate[i] = omega;
    }
    const length = end - start;
    if (omega === 0) {
      x += speed * length * cos;
      y += speed * length * sin;
    } else {
      x += (speed / omega) * (Math.sin(yaw + omega * length) - sin);
      y -= (speed / omega) * (Math.cos(yaw + omega * length) - cos);
    }
    yaw += omega * length;
    start = end;
  }
  return truth;
}
