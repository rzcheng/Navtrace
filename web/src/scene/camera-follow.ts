import type { MethodId, RunResult } from "../core/contract.ts";
import { DURATION_US, GRID_STEP_US } from "../core/contract.ts";
import { addPose, depthOf, disc, framePoints, padLens, pxPerMeterAt, subtractPose } from "./camera-pose.ts";
import type { Lens, Pose, Vec } from "./camera-pose.ts";
import { APRON } from "./environment-layout.ts";

/** Where the orbit camera looks from, and what it keeps in view. */
export interface FollowView {
  result: RunResult;
  /** Estimates to keep in view beside the real robot. */
  methods: readonly MethodId[];
  lens: Lens;
  azimuth: number;
  polar: number;
  /** Seconds of the true path behind the robot to show when there is room. */
  trailS: number;
}

/** Seconds of the track ahead to show, so the robot is not driving off screen. */
const AHEAD_S = 4;
/** Drawn length of the robot, in meters, and the size it should have on screen. */
const ROBOT_M = 1.95;
const ROBOT_PX = { most: 60, share: 0.085 };
/** The trail gives way to a readable robot while every estimate is this near. */
const NEAR_M = 10;
const FAR_M = 20;
/** Clear ground around each robot. */
const AROUND_M = 2.6;
/** 0 centers the picture on the robots, 1 on the robots and the whole trail. */
const AIM_AT_TRAIL = 0.45;
/** A shifted GPS fix stays in view for this long around its own time. */
const FAULT_S = { before: 1.5, after: 3 };
/** Room for the signs beside the robots, in CSS pixels. */
export const SIGN_ROOM = { left: 34, right: 34, top: 50, bottom: 30 };

/** Framings are worked out this far apart and blended over twice BLEND_S. */
const STEP_S = 0.5;
const BLEND_S = 2;
const END_S = DURATION_US / 1e6;

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

export function smoothstep(from: number, to: number, value: number): number {
  const t = clamp((value - from) / (to - from), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Keeps a far-off estimate from pulling the camera off the test track. */
const onTrack = (x: number, y: number): [number, number] => [
  clamp(x, APRON.x0, APRON.x1),
  clamp(y, APRON.y0, APRON.y1),
];

/** The framing for one instant, before it is smoothed over time. */
export function framingAt({ result, methods, lens, azimuth, polar, trailS }: FollowView, timeS: number): Pose {
  const { truth, fixes } = result.recording;
  const at = (s: number) => Math.round((clamp(s, 0, END_S) * 1e6) / GRID_STEP_US);
  const now = at(timeS);
  const robot: Vec = [truth.px[now]!, truth.py[now]!, 0];

  const robots: Vec[] = disc(robot[0], robot[1], AROUND_M);
  let gap = 0;
  for (const id of methods) {
    const { px, py } = result.methods[id].run;
    if (!Number.isFinite(px[now]! + py[now]!)) continue;
    const [x, y] = onTrack(px[now]!, py[now]!);
    robots.push(...disc(x, y, AROUND_M));
    gap = Math.max(gap, Math.hypot(x - robot[0], y - robot[1]));
  }
  for (const { tUs, x, y, kind } of fixes) {
    const age = timeS - tUs / 1e6;
    if (kind === "offset" && age > -FAULT_S.before && age < FAULT_S.after) robots.push(...disc(...onTrack(x, y), 1.5));
  }
  const trail: Vec[] = [];
  for (let s = -trailS; s <= AHEAD_S; s += 0.5) trail.push([truth.px[at(timeS + s)]!, truth.py[at(timeS + s)]!, 0]);

  const room = padLens(lens, SIGN_ROOM);
  const close = framePoints(robots, azimuth, polar, room);
  const wide = framePoints([...robots, ...trail], azimuth, polar, room);

  // Every camera between these two keeps the robots in view, because each
  // screen edge is a flat plane. Move back only as far as the robot stays large.
  const widthPx = 2 * lens.tanX * pxPerMeterAt(1, lens);
  const wantedPx = Math.min(ROBOT_PX.most, ROBOT_PX.share * widthPx);
  const from = depthOf(close, robot);
  const to = depthOf(wide, robot);
  const readable = (ROBOT_M * pxPerMeterAt(1, lens)) / wantedPx;
  const back = Math.max(clamp((readable - from) / Math.max(1e-6, to - from), 0, 1), smoothstep(NEAR_M, FAR_M, gap));
  // Moving back also keeps them in view, so the aim can stay nearer to the
  // robots than to the trail, which may run out of the picture.
  const aim = AIM_AT_TRAIL * back;
  const [near, far] = [Math.exp(close.logDistance), Math.exp(wide.logDistance)];
  return {
    ...close,
    x: close.x + aim * (wide.x - close.x),
    y: close.y + aim * (wide.y - close.y),
    // At the start there is no trail yet, so keep back from the robot as well.
    logDistance: Math.log(near + back * (far - near) + Math.max(0, readable - Math.max(from, to))),
  };
}

/**
 * Follows the action over time. The pose depends only on the time shown, so
 * scrubbing and playing look the same, and it is an average over a few seconds,
 * so a jump in an estimate moves the camera gently.
 */
export class Follower {
  private view: FollowView | null = null;
  private readonly poses = new Map<number, Pose>();

  pose(view: FollowView, timeS: number): Pose {
    const { view: last } = this;
    const same =
      last &&
      (["result", "lens", "azimuth", "polar", "trailS"] as const).every((key) => last[key] === view[key]) &&
      last.methods.join() === view.methods.join();
    if (!same) {
      this.view = view;
      this.poses.clear();
    }
    // Weights of a raised cosine at this spacing always add up to one.
    const first = this.framing(Math.round(timeS / STEP_S));
    let pose = first;
    for (let k = Math.floor((timeS - BLEND_S) / STEP_S) + 1; k * STEP_S < timeS + BLEND_S; k++) {
      const share = (STEP_S / (2 * BLEND_S)) * (1 + Math.cos((Math.PI * (k * STEP_S - timeS)) / BLEND_S));
      const other = this.framing(clamp(k, 0, END_S / STEP_S));
      pose = addPose(pose, subtractPose(other, first), share);
    }
    return pose;
  }

  private framing(k: number): Pose {
    let pose = this.poses.get(k);
    if (!pose) this.poses.set(k, (pose = framingAt(this.view!, k * STEP_S)));
    return pose;
  }
}
