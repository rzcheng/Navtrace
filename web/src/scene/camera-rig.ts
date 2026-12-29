import type { AppState, CameraMode, MethodId, PathId, RunResult, StageFocus } from "../core/contract.ts";
import { GRID_SIZE } from "../core/contract.ts";
import {
  addPose,
  disc,
  framePoints,
  groundAt,
  limitPose,
  padLens,
  poseSize,
  subtractPose,
} from "./camera-pose.ts";
import type { Lens, Pose, Vec } from "./camera-pose.ts";
import { Follower, SIGN_ROOM, smoothstep } from "./camera-follow.ts";
import { APRON } from "./environment-layout.ts";

const DEGREE = Math.PI / 180;

/**
 * The orbit camera looks from the southwest, over the path already driven.
 * Tall panes look further along the path and more steeply, so it fills them.
 */
function orbitAngle(lens: Lens): { azimuth: number; polar: number } {
  const tall = Math.min(1, Math.max(0, (1.5 - lens.tanX / lens.tanY) / 0.9));
  return { azimuth: (-127 - 24 * tall) * DEGREE, polar: (58 - 6 * tall) * DEGREE };
}
/** Seconds of path the orbit camera shows behind the robot, if it fits. */
const TRAIL_S = { alone: 15, sideBySide: 20 };
const FOCUS_POLAR = 50 * DEGREE;
/** Low enough that the hills and a strip of sky show above the track. */
const CHASE_POLAR = 75 * DEGREE;
/** Steeper, to keep the real robot and a lost estimate apart on screen. */
const CHASE_WIDE_POLAR = 60 * DEGREE;
const NORTH_UP = -Math.PI / 2;

/** Meters kept in view around the robot by the chase camera. */
const CHASE_RADIUS_M = 4.2;
/** Half width of the smoothing window along the followed path, in grid samples. */
const CHASE_WINDOW = 90;
/** The chase camera changes from following to framing both over this gap. */
const CHASE_SPLIT_M = { from: 4, to: 8 };

const SWOOP_S = 0.9;
/** Time constant that takes the steps out of wheel and key input. */
const SOFT_S = 0.05;
const JUMP_S = 1.5;

/** Used before the first run: the box that holds the fixed true path. */
const TRACK: readonly Vec[] = [
  [0, 0, 0],
  [72, 0, 0],
  [72, 31.2, 0],
  [0, 31.2, 0],
];

type Track = { px: Float64Array; py: Float64Array; yaw: Float64Array };

/** What the camera does by itself, before the viewer touches it. */
interface Wanted {
  mode: CameraMode;
  focus: StageFocus | null;
  result: RunResult | null;
  followed: PathId;
  visible: AppState["visible"];
  lens: Lens;
  timeS: number;
  /**
   * What the viewer chose. Null means automatic framing. For the orbit camera
   * it is the change from that framing, so it keeps following the robot.
   */
  own: { orbit: Pose | null; top: Pose | null; focus: Pose | null };
  chase: { azimuth: number; polar: number; zoom: number };
}

const NO_CHASE = { azimuth: 0, polar: 0, zoom: 0 };

export interface CameraEdit {
  /** Radians to turn and tilt. */
  turn?: number;
  tilt?: number;
  /** Change in log distance; positive moves away. */
  zoom?: number;
  /** Screen point (CSS px from the pane center) that zooming keeps still. */
  at?: readonly [number, number];
  /** Drags the ground from one screen point to another. */
  pan?: { from: readonly [number, number]; to: readonly [number, number] };
  /** Smooth this step, for wheel and keys. Drags follow the hand exactly. */
  soft?: boolean;
}

function trackOf(result: RunResult, path: PathId): Track {
  return path === "truth" ? result.recording.truth : result.methods[path].run;
}

/**
 * Average pose of the followed path around the playhead. It depends only on
 * the time shown, so scrubbing and playing look the same, and the small jumps
 * an estimate makes at each GPS fix do not shake the camera.
 */
function smoothPose(track: Track, timeS: number): { x: number; y: number; yaw: number } | null {
  const center = timeS * 100;
  let [weight, x, y, cos, sin] = [0, 0, 0, 0, 0];
  const first = Math.ceil((center - CHASE_WINDOW) / 6) * 6;
  for (let i = first; i <= center + CHASE_WINDOW; i += 6) {
    const w = 0.5 + 0.5 * Math.cos((Math.PI * (i - center)) / CHASE_WINDOW);
    const k = Math.min(GRID_SIZE - 1, Math.max(0, i));
    weight += w;
    x += w * track.px[k]!;
    y += w * track.py[k]!;
    cos += w * Math.cos(track.yaw[k]!);
    sin += w * Math.sin(track.yaw[k]!);
  }
  return Number.isFinite(x + y + cos + sin) ? { x: x / weight, y: y / weight, yaw: Math.atan2(sin, cos) } : null;
}

/** Points to frame, kept until the run or the visible paths change. */
interface Framing {
  result: RunResult;
  visible: AppState["visible"];
  points: Vec[];
}

/** Decides where the shared camera is on every frame. */
export class CameraRig {
  private readonly methods: readonly MethodId[];
  /** Methods drawn in every pane, so any pane can show them being followed. */
  private readonly shared: readonly MethodId[];
  private readonly reducedMotion: () => boolean;
  private wanted: Wanted | null = null;
  /** Automatic framing or viewer's pose, without easing. */
  private goal: Pose | null = null;
  /** Easing offsets, both added to the goal and both on their way to zero. */
  private swoop: Pose | null = null;
  private swoopAge = 0;
  private soft: Pose | null = null;
  /** A focus the viewer has dismissed by picking another camera. */
  private dismissed: StageFocus | null = null;
  private bounds: Framing | null = null;
  private readonly follower = new Follower();
  private readonly trailS: number;

  constructor(panes: readonly (readonly MethodId[])[], reducedMotion: () => boolean) {
    this.methods = [...new Set(panes.flat())];
    this.shared = this.methods.filter((id) => panes.every((methods) => methods.includes(id)));
    this.trailS = panes.length > 1 ? TRAIL_S.sideBySide : TRAIL_S.alone;
    this.reducedMotion = reducedMotion;
  }

  /** Advances by dt seconds. `still` skips easing, for a resized pane. */
  update(state: AppState, lens: Lens, dt: number, still: boolean): Pose {
    const last = this.wanted;
    if (last && state.camera !== last.mode && state.focus === last.focus) this.dismissed = state.focus;
    if (state.focus !== this.dismissed) this.dismissed = null;
    const focus = this.dismissed ? null : state.focus;
    const next: Wanted = {
      mode: state.camera,
      focus,
      result: state.result,
      followed: state.followed,
      visible: state.visible,
      lens,
      timeS: state.timeS,
      own: last && last.focus !== focus ? { ...last.own, focus: null } : (last?.own ?? { orbit: null, top: null, focus: null }),
      chase: last?.chase ?? NO_CHASE,
    };
    this.wanted = next;
    this.goal = this.poseFor(next);
    this.age(dt);

    if (last && (last.result || !next.result) && !still) {
      const jumped = Math.abs(next.timeS - last.timeS) > JUMP_S;
      const changed = (["mode", "focus", "result", "followed", "visible", "lens"] as const).some(
        (key) => last[key] !== next[key],
      );
      if (changed || jumped) {
        this.ease(this.poseFor(jumped ? last : { ...last, timeS: next.timeS }));
      }
    } else if (last) {
      this.swoop = this.soft = null;
    }
    return this.shown();
  }

  /** True while an easing still has to be drawn. */
  get moving(): boolean {
    return this.swoop !== null || this.soft !== null;
  }

  /** Applies one step of viewer input. */
  edit(change: CameraEdit): void {
    const { wanted, goal } = this;
    if (!wanted || !goal) return;
    const slot = this.slot(wanted);
    if (slot === "chase") {
      const { azimuth, polar, zoom } = wanted.chase;
      this.replace(
        {
          chase: {
            azimuth: azimuth + (change.turn ?? 0),
            polar: Math.min(9 * DEGREE, Math.max(-CHASE_POLAR, polar + (change.tilt ?? 0))),
            zoom: Math.min(2, Math.max(-1, zoom + (change.zoom ?? 0))),
          },
        },
        change.soft,
      );
      return;
    }

    // Any drag takes over from wherever an easing has got to.
    let pose = goal;
    if (this.swoop) {
      pose = this.shown();
      this.swoop = this.soft = null;
      this.goal = pose;
    }
    const { lens } = wanted;
    let next = { ...pose };
    if (wanted.mode !== "top") {
      next.azimuth += change.turn ?? 0;
      next.polar += change.tilt ?? 0;
    }
    next.logDistance += change.zoom ?? 0;
    next = limitPose(next, APRON);
    const [from, to] = change.pan ? [change.pan.from, change.pan.to] : [change.at, change.at];
    if (from && to) {
      const grabbed = groundAt(pose, lens, ...from);
      const now = groundAt(next, lens, ...to);
      if (grabbed && now) {
        next.x += grabbed.x - now.x;
        next.y += grabbed.y - now.y;
      }
    }
    next = limitPose(next, APRON);
    const chosen = slot === "orbit" ? subtractPose(next, this.orbitPose(wanted)) : next;
    this.replace({ own: { ...wanted.own, [slot]: chosen } }, change.soft);
  }

  /** Puts the current camera back to its automatic framing. */
  reset(): void {
    if (!this.wanted) return;
    const from = this.goal;
    const slot = this.slot(this.wanted);
    this.wanted =
      slot === "chase"
        ? { ...this.wanted, chase: NO_CHASE }
        : { ...this.wanted, own: { ...this.wanted.own, [slot]: null } };
    this.goal = this.poseFor(this.wanted);
    if (from) this.ease(from);
  }

  private slot(wanted: Wanted): "focus" | "orbit" | "top" | "chase" {
    if (wanted.focus) return "focus";
    return wanted.mode === "chase" && !wanted.result ? "orbit" : wanted.mode;
  }

  private replace(patch: Partial<Wanted>, soft = false): void {
    const before = this.goal!;
    this.wanted = { ...this.wanted!, ...patch };
    this.goal = this.poseFor(this.wanted);
    if (!soft || this.reducedMotion()) return;
    const step = subtractPose(before, this.goal);
    this.soft = this.soft ? addPose(step, this.soft) : step;
  }

  /** Starts gliding from a pose the camera had to the new goal. */
  private ease(from: Pose): void {
    if (this.reducedMotion()) return;
    const step = subtractPose(from, this.goal!);
    if (poseSize(step, this.goal!.logDistance) < 0.002) return;
    this.swoop = this.swoop ? addPose(step, this.swoop, this.swoopWeight()) : step;
    this.swoopAge = 0;
  }

  private swoopWeight(): number {
    const t = Math.min(1, this.swoopAge / SWOOP_S);
    return 1 - t * t * t * (t * (6 * t - 15) + 10);
  }

  private age(dt: number): void {
    this.swoopAge += dt;
    if (this.swoopAge >= SWOOP_S) this.swoop = null;
    if (!this.soft) return;
    this.soft = addPose(subtractPose(this.soft, this.soft), this.soft, Math.exp(-dt / SOFT_S));
    if (poseSize(this.soft, this.goal!.logDistance) < 0.0005) this.soft = null;
  }

  private shown(): Pose {
    let pose = this.goal!;
    if (this.swoop) pose = addPose(pose, this.swoop, this.swoopWeight());
    if (this.soft) pose = addPose(pose, this.soft);
    // Two easings can add up to a dip, so check the ground last.
    return this.moving ? limitPose(pose, { x0: -Infinity, x1: Infinity, y0: -Infinity, y1: Infinity }) : pose;
  }

  private poseFor(wanted: Wanted): Pose {
    const { lens, focus, mode } = wanted;
    const slot = this.slot(wanted);
    if (slot === "chase") return this.chasePose(wanted);
    if (slot === "orbit") {
      const auto = this.orbitPose(wanted);
      return wanted.own.orbit ? limitPose(addPose(auto, wanted.own.orbit), APRON) : auto;
    }
    const own = wanted.own[slot];
    if (own) return { ...own, shiftX: lens.shiftX, shiftY: lens.shiftY };

    if (focus) {
      const azimuth = mode === "top" ? NORTH_UP : orbitAngle(lens).azimuth + (wanted.own.orbit?.azimuth ?? 0);
      const polar = mode === "top" ? 0 : FOCUS_POLAR;
      return limitPose(framePoints(disc(focus.x, focus.y, Math.max(1.5, focus.radiusM)), azimuth, polar, lens), APRON);
    }
    return limitPose(framePoints(this.actionBox(wanted), NORTH_UP, 0, lens), APRON);
  }

  /** The recent path, the robot and every estimate on show, or the empty track. */
  private orbitPose({ result, visible, lens, timeS }: Wanted): Pose {
    const { azimuth, polar } = orbitAngle(lens);
    if (!result) return limitPose(framePoints(TRACK, azimuth, polar, lens), APRON);
    const methods = this.methods.filter((id) => visible[id]);
    return limitPose(
      this.follower.pose({ result, methods, lens, azimuth, polar, trailS: this.trailS }, timeS),
      APRON,
    );
  }

  private chasePose({ result, followed, visible, timeS, lens, chase }: Wanted): Pose {
    const truth = smoothPose(result!.recording.truth, timeS)!;
    // Side by side, an estimate missing from one pane would leave that pane
    // following nothing, so the camera follows the real robot instead.
    const inEveryPane = followed !== "truth" && this.shared.includes(followed);
    const at = (inEveryPane && smoothPose(trackOf(result!, followed), timeS)) || truth;
    // Step back as the estimates on show and the real robot part ways.
    const shown = inEveryPane ? [followed] : this.methods.filter((m) => visible[m] && !this.shared.includes(m));
    const estimates = shown.flatMap((id) => smoothPose(trackOf(result!, id), timeS) ?? []);
    const gap = Math.max(0, ...estimates.map(({ x, y }) => Math.hypot(x - truth.x, y - truth.y)));
    const radius = CHASE_RADIUS_M * (1 + Math.min(1.5, gap / 7));
    const distance = radius / Math.min(lens.tanX, lens.tanY);
    const ahead = radius * 0.35;
    const azimuth = at.yaw + Math.PI + chase.azimuth;
    const anywhere = { x0: -Infinity, x1: Infinity, y0: -Infinity, y1: Infinity };
    const close = limitPose(
      {
        x: at.x + ahead * Math.cos(at.yaw),
        y: at.y + ahead * Math.sin(at.yaw),
        h: 0.6,
        logDistance: Math.log(distance) + chase.zoom,
        azimuth,
        polar: CHASE_POLAR + chase.polar,
        shiftX: lens.shiftX,
        shiftY: lens.shiftY,
      },
      anywhere,
    );
    const apart = smoothstep(CHASE_SPLIT_M.from, CHASE_SPLIT_M.to, gap);
    if (apart === 0) return close;
    // Far apart, staying close to one robot would lose the others, so keep the
    // real one and the estimates in view.
    const ends = [truth, ...estimates].flatMap(({ x, y }) => disc(x, y, 3));
    const polar = Math.max(0, CHASE_WIDE_POLAR + chase.polar);
    const all = framePoints(ends, azimuth, polar, padLens(lens, SIGN_ROOM));
    all.logDistance += chase.zoom;
    return limitPose(addPose(close, subtractPose(all, close), apart), anywhere);
  }

  /** Corners of the box around every visible path, over the whole run. */
  private actionBox({ result, visible }: Wanted): readonly Vec[] {
    if (!result) return TRACK;
    if (this.bounds?.result === result && this.bounds.visible === visible) return this.bounds.points;
    let [x0, x1, y0, y1] = [Infinity, -Infinity, Infinity, -Infinity];
    const shown: PathId[] = ["truth", ...this.methods.filter((id) => visible[id])];
    for (const id of shown) {
      const { px, py } = trackOf(result, id);
      for (let i = 0; i < px.length; i += 10) {
        const [x, y] = [px[i]!, py[i]!];
        if (!onApron(x, y)) continue;
        [x0, x1, y0, y1] = [Math.min(x0, x), Math.max(x1, x), Math.min(y0, y), Math.max(y1, y)];
      }
    }
    const margin = 3.5;
    [x0, x1, y0, y1] = [x0 - margin, x1 + margin, y0 - margin, y1 + margin];
    const points: Vec[] = [
      [x0, y0, 0],
      [x1, y0, 0],
      [x1, y1, 0],
      [x0, y1, 0],
    ];
    this.bounds = { result, visible, points };
    return points;
  }
}

/** A run that leaves the track should not shrink everything else. */
const onApron = (x: number, y: number) => x > APRON.x0 && x < APRON.x1 && y > APRON.y0 && y < APRON.y1;
