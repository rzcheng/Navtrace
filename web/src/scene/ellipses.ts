import {
  CircleGeometry,
  Color,
  DynamicDrawUsage,
  GreaterDepth,
  Group,
  Mesh,
  MeshBasicMaterial,
  Vector3,
} from "three";
import type { Camera } from "three";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/addons/lines/LineSegmentsGeometry.js";
import type { MethodId, MethodRun, RunResult } from "../core/contract.ts";
import { DURATION_US, GRID_SIZE, GRID_STEP_US, STATE_SIZE } from "../core/contract.ts";
import type { Ellipse } from "../core/ellipse.ts";
import { covarianceEllipse } from "../core/ellipse.ts";
import { IDENTITY } from "../ui/identity.ts";
import type { FrameContext, LayerOptions, SceneLayer } from "./layer.ts";
import { toScene } from "./layer.ts";
import { watchedFilter } from "./robot-gps.ts";

/** A faint past ellipse stays on the ground at every multiple of this time. */
export const GHOST_STEP_S = 5;
/**
 * Longer past ellipses are not kept: a few of them cover the whole track with
 * stripes. The live ellipse and the uncertainty chart still show that growth.
 */
export const GHOST_MAX_M = 6;

type FilterId = Exclude<MethodId, "dr">;
/** Dead reckoning has no covariance, so it never gets an ellipse. */
const FILTERS: readonly FilterId[] = ["ekf", "gated"];

const COV_SIZE = STATE_SIZE * STATE_SIZE;
/** Straight pieces per outline. Even steps of angle crowd the sharp ends. */
const OUTLINE_STEPS = 180;
const MAX_DASHES = 96;
/** Painted share of each dash, as in the charts' 7-on, 3-off pattern. */
const DASH_SHARE = 0.7;
const MAX_SEGMENTS = OUTLINE_STEPS + MAX_DASHES + 4;

/** Height above the ground, in meters. Path trails and markers sit nearby. */
const FILL_HEIGHT_M = 0.03;
const EDGE_HEIGHT_M = 0.045;

const EDGE_PX = 2.25;
const GHOST_PX = 1.25;
/** Axis ticks reach this far from the edge on screen. */
const TICK_PX = 5;
/** Below this semi-major axis on screen, the locator ring helps find it. */
const LOCATOR_FULL_PX = 12;
const LOCATOR_GONE_PX = 16;
const LOCATOR_RADIUS_PX = 16;

// ---------------------------------------------------------------- geometry

/** A filter's position estimate and its 95% ellipse, in world meters. */
export interface EllipsePose {
  x: number;
  y: number;
  ellipse: Ellipse;
}

/** Row of run.gps at each grid sample, or -1 when no fix reached the filter. */
export function gpsRows(run: MethodRun): Int32Array {
  const rows = new Int32Array(GRID_SIZE).fill(-1);
  for (let g = 0; g < run.gps.count; g++) {
    const k = run.gps.tUs[g]! / GRID_STEP_US;
    if (Number.isInteger(k) && k >= 0 && k < GRID_SIZE) rows[k] = g;
  }
  return rows;
}

/**
 * The estimate and position covariance at any playhead time. Between grid
 * samples it blends the covariance entries, which keeps the matrix positive
 * semidefinite. When a GPS fix lands on the next sample it blends toward the
 * filter's own prediction just before that fix, so a correction is a clean
 * jump at its real time and never a fast slide.
 */
export function ellipseAt(run: MethodRun, rows: Int32Array, timeS: number): EllipsePose | null {
  const { cov, gps } = run;
  if (!cov) return null;
  // Rounding keeps 39.9 s on its own sample instead of just before it.
  const at = Math.round(Math.min(DURATION_US, Math.max(0, timeS * 1e6))) / GRID_STEP_US;
  const i = Math.floor(at);
  const f = at - i;
  const next = Math.min(i + 1, GRID_SIZE - 1);
  const g = rows[next]!;
  const mix = (from: number, to: number) => (f === 0 ? from : from + f * (to - from));
  const mixCov = (entry: number) =>
    mix(cov[i * COV_SIZE + entry]!, g >= 0 ? gps.preCov[g * COV_SIZE + entry]! : cov[next * COV_SIZE + entry]!);
  const x = mix(run.px[i]!, g >= 0 ? gps.pre[g * STATE_SIZE]! : run.px[next]!);
  const y = mix(run.py[i]!, g >= 0 ? gps.pre[g * STATE_SIZE + 1]! : run.py[next]!);
  const ellipse = covarianceEllipse(mixCov(0), mixCov(1), mixCov(STATE_SIZE + 1));
  if (!Number.isFinite(x + y + ellipse.major + ellipse.minor + ellipse.angle)) return null;
  return { x, y, ellipse };
}

/** World point at `along` and `across` meters on the major and minor axes. */
function onAxes({ x, y, ellipse }: EllipsePose, along: number, across: number): [number, number] {
  const c = Math.cos(ellipse.angle);
  const s = Math.sin(ellipse.angle);
  return [x + c * along - s * across, y + s * along + c * across];
}

/** Writes one straight piece in scene coordinates as segment number `at`. */
function writeSegment(out: Float32Array, at: number, a: [number, number], b: [number, number]): void {
  out.set(toScene(...a, EDGE_HEIGHT_M), at * 6);
  out.set(toScene(...b, EDGE_HEIGHT_M), at * 6 + 3);
}

/**
 * Writes the ellipse outline from segment `at` and returns the next free one.
 * With dashes, they have equal length on the ground. Zero draws a solid line.
 */
export function writeOutline(out: Float32Array, at: number, pose: EllipsePose, dashes = 0): number {
  const { major, minor } = pose.ellipse;
  const points: [number, number][] = [];
  const lengths = [0];
  for (let k = 0; k <= OUTLINE_STEPS; k++) {
    const u = (2 * Math.PI * k) / OUTLINE_STEPS;
    const point = onAxes(pose, major * Math.cos(u), minor * Math.sin(u));
    if (k > 0) {
      const last = points[k - 1]!;
      lengths.push(lengths[k - 1]! + Math.hypot(point[0] - last[0], point[1] - last[1]));
    }
    points.push(point);
  }
  const pitch = dashes > 0 ? lengths[OUTLINE_STEPS]! / dashes : 0;
  for (let k = 0; k < OUTLINE_STEPS; k++) {
    const [a, b] = [points[k]!, points[k + 1]!];
    if (dashes === 0) {
      writeSegment(out, at++, a, b);
      continue;
    }
    const [from, to] = [lengths[k]!, lengths[k + 1]!];
    if (to <= from) continue;
    const between = (s: number): [number, number] => {
      const f = (s - from) / (to - from);
      return [a[0] + f * (b[0] - a[0]), a[1] + f * (b[1] - a[1])];
    };
    // A dash is centered on the end of the major axis.
    const lead = (DASH_SHARE * pitch) / 2;
    for (let n = Math.floor((from + lead) / pitch); n * pitch - lead < to; n++) {
      const start = Math.max(from, n * pitch - lead);
      const end = Math.min(to, n * pitch + lead);
      if (end > start) writeSegment(out, at++, between(start), between(end));
    }
  }
  return at;
}

/** Ticks across the edge at the major axis ends, inward at the minor ones. */
export function writeTicks(out: Float32Array, at: number, pose: EllipsePose, tickM: number): number {
  const { major, minor } = pose.ellipse;
  // A circle has no major axis, so there is nothing to mark.
  if (!(minor < 0.99 * major)) return at;
  const long = Math.min(tickM, 0.3 * major);
  const short = Math.min(tickM, 0.3 * minor);
  for (const side of [1, -1]) {
    writeSegment(out, at++, onAxes(pose, side * (major - long), 0), onAxes(pose, side * (major + long), 0));
    if (short > 0) {
      writeSegment(out, at++, onAxes(pose, 0, side * (minor - short)), onAxes(pose, 0, side * minor));
    }
  }
  return at;
}

/** Longer outlines get more dashes, so none grows into a solid line. */
export function dashCount({ major }: Ellipse): number {
  if (major < 2) return 24;
  return major < 20 ? 48 : MAX_DASHES;
}

/** A small ellipse has a clear tint. A 100 m one is almost only its edge. */
export function fillOpacity({ major }: Ellipse): number {
  const t = Math.min(1, Math.max(0, Math.log(Math.max(major, 1e-6)) / Math.log(40)));
  return 0.32 + t * (0.05 - 0.32);
}

/** Pixels per meter at a scene point, or 0 when it is behind the camera. */
export function pixelsPerMeter(camera: Camera, heightPx: number, point: Vector3): number {
  const projection = camera.projectionMatrix.elements;
  const depth = -point.clone().applyMatrix4(camera.matrixWorldInverse).z;
  const w = projection[11] === -1 ? depth : 1; // Perspective or orthographic.
  return w > 0 ? (projection[5]! * heightPx) / 2 / w : 0;
}

// ------------------------------------------------------------------- lines

/** A segment list with room to rewrite it in place. */
class SegmentBuffer {
  readonly geometry = new LineSegmentsGeometry();
  readonly positions: Float32Array;

  constructor(capacity: number) {
    this.positions = new Float32Array(capacity * 6);
    this.geometry.setPositions(this.positions);
    this.geometry.instanceCount = 0;
    // Both ends share this buffer. Tell WebGL that it changes often.
    this.buffer.setUsage(DynamicDrawUsage);
  }

  commit(count: number): void {
    this.geometry.instanceCount = count;
    this.buffer.needsUpdate = true;
  }

  private get buffer() {
    const start = this.geometry.getAttribute("instanceStart");
    if (!("data" in start)) throw new Error("line positions are not interleaved");
    return start.data;
  }
}

function lines(buffer: SegmentBuffer, material: LineMaterial, order: number): LineSegments2 {
  const mesh = new LineSegments2(buffer.geometry, material);
  // Positions change in place, so a cached bounding sphere would go stale.
  mesh.frustumCulled = false;
  mesh.renderOrder = order;
  return mesh;
}

/**
 * Screen-space reticle: four arcs with diagonal pointers, in pixels. It says
 * "look here" and carries no size, so it must not look like an ellipse.
 */
function locatorGeometry(radius: number): LineSegmentsGeometry {
  const points: number[] = [];
  const add = (r: number, angle: number) => points.push(r * Math.cos(angle), r * Math.sin(angle), 0);
  const [half, steps] = [Math.PI / 7, 8];
  for (let quarter = 0; quarter < 4; quarter++) {
    const middle = ((quarter + 0.5) * Math.PI) / 2;
    for (let k = 0; k < steps; k++) {
      add(radius, middle - half + (2 * half * k) / steps);
      add(radius, middle - half + (2 * half * (k + 1)) / steps);
    }
    add(radius, middle);
    add(radius + 5, middle);
  }
  const geometry = new LineSegmentsGeometry();
  geometry.setPositions(points);
  return geometry;
}

/** Everything drawn for one filter. */
class FilterEllipse {
  readonly object = new Group();
  private readonly live = new Group();
  private readonly fill: Mesh<CircleGeometry, MeshBasicMaterial>;
  private readonly edgeBuffer = new SegmentBuffer(MAX_SEGMENTS);
  private readonly ghostBuffer: SegmentBuffer;
  private readonly locator: LineSegments2;
  private readonly materials: LineMaterial[];
  /** Segments to draw once 0, 1, 2... past ellipses have been passed. */
  private ghostEnds: number[] = [0];
  private run: MethodRun | null = null;
  private rows: Int32Array = new Int32Array(0);
  private drawnTime = NaN;
  private drawnScale = NaN;
  private readonly center = new Vector3();
  private readonly dashed: boolean;

  constructor(method: FilterId) {
    const color = IDENTITY[method].onTarmac;
    this.dashed = IDENTITY[method].dash !== "";
    // The dashed line goes on top, so both show while the filters agree.
    const order = this.dashed ? 1 : 0;

    const disc = new CircleGeometry(1, 128).rotateX(-Math.PI / 2);
    this.fill = new Mesh(
      disc,
      new MeshBasicMaterial({
        color,
        transparent: true,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -3,
        polygonOffsetUnits: -3,
      }),
    );
    this.fill.renderOrder = 2 + order;

    const base = {
      color,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
    };
    const edge = new LineMaterial({ ...base, linewidth: EDGE_PX });
    // Mixed with the tarmac color instead of made transparent: transparent
    // pieces would show a darker bead at every joint.
    const faint = new Color(color).lerp(new Color("#34363a"), 0.55);
    const ghost = new LineMaterial({ ...base, color: faint, linewidth: GHOST_PX });
    const ring = new LineMaterial({ color, linewidth: 1.5, transparent: true, depthTest: false, depthWrite: false });
    // Where a robot stands in front of the edge, the edge shows through it.
    const behind = new LineMaterial({ ...base, linewidth: EDGE_PX, opacity: 0.75, depthFunc: GreaterDepth });
    this.materials = [edge, ghost, ring, behind];

    const ghostCount = Math.floor(DURATION_US / 1e6 / GHOST_STEP_S);
    this.ghostBuffer = new SegmentBuffer(ghostCount * MAX_SEGMENTS);
    this.locator = new LineSegments2(locatorGeometry(LOCATOR_RADIUS_PX), ring);
    this.locator.frustumCulled = false;
    this.locator.renderOrder = 20 + order;

    this.live.add(this.fill, lines(this.edgeBuffer, edge, 6 + order));
    this.live.add(lines(this.edgeBuffer, behind, 16 + order), this.locator);
    this.object.add(lines(this.ghostBuffer, ghost, 4 + order), this.live);
    this.object.name = `ellipse-${method}`;
    this.live.name = "live";
    this.fill.name = "fill";
    this.locator.name = "locator";
    this.object.visible = false;
  }

  setRun(run: MethodRun | null): void {
    this.run = run;
    this.drawnTime = NaN;
    this.ghostEnds = [0];
    if (!run) return;
    this.rows = gpsRows(run);
    let end = 0;
    for (let t = GHOST_STEP_S; t <= DURATION_US / 1e6; t += GHOST_STEP_S) {
      const pose = ellipseAt(run, this.rows, t);
      if (pose && pose.ellipse.major <= GHOST_MAX_M) end = writeOutline(this.ghostBuffer.positions, end, pose, this.dashes(pose));
      this.ghostEnds.push(end);
    }
    this.ghostBuffer.commit(0);
  }

  update({ timeS, camera, height }: FrameContext, shown: boolean, followed: boolean): void {
    this.object.visible = shown && this.run !== null;
    if (!this.run || !this.object.visible) return;

    const pose = ellipseAt(this.run, this.rows, timeS);
    this.live.visible = pose !== null;
    // Only ellipses already passed: the filter does not know its future.
    const passed = Math.min(this.ghostEnds.length - 1, Math.floor(timeS / GHOST_STEP_S + 1e-9));
    this.ghostBuffer.geometry.instanceCount = this.ghostEnds[passed]!;
    if (!pose) return;

    const { ellipse } = pose;
    this.center.set(...toScene(pose.x, pose.y, FILL_HEIGHT_M));
    const scale = pixelsPerMeter(camera, height, this.center);
    if (timeS !== this.drawnTime || scale !== this.drawnScale) {
      this.drawnTime = timeS;
      this.drawnScale = scale;
      this.fill.position.copy(this.center);
      // Scene y is up and scene z is south, so the angle keeps its sign.
      this.fill.rotation.y = ellipse.angle;
      // A zero scale has no inverse. A micrometer is invisible either way.
      this.fill.scale.set(Math.max(ellipse.major, 1e-6), 1, Math.max(ellipse.minor, 1e-6));
      this.fill.material.opacity = fillOpacity(ellipse);
      let end = writeOutline(this.edgeBuffer.positions, 0, pose, this.dashes(pose));
      if (scale > 0) end = writeTicks(this.edgeBuffer.positions, end, pose, TICK_PX / scale);
      this.edgeBuffer.commit(end);
    }

    const majorPx = ellipse.major * scale;
    const strength = Math.min(1, (LOCATOR_GONE_PX - majorPx) / (LOCATOR_GONE_PX - LOCATOR_FULL_PX));
    this.locator.visible = followed && scale > 0 && strength > 0;
    if (this.locator.visible) {
      this.locator.material.opacity = strength;
      this.locator.position.copy(this.center);
      this.locator.quaternion.setFromRotationMatrix(camera.matrixWorld);
      this.locator.scale.setScalar(1 / scale);
    }
  }

  dispose(): void {
    this.fill.geometry.dispose();
    this.fill.material.dispose();
    this.edgeBuffer.geometry.dispose();
    this.ghostBuffer.geometry.dispose();
    this.locator.geometry.dispose();
    for (const material of this.materials) material.dispose();
  }

  private dashes({ ellipse }: EllipsePose): number {
    return this.dashed ? dashCount(ellipse) : 0;
  }
}

/**
 * Each filter's own nominal 95% position ellipse, from the position block of
 * its covariance. It is centered on the estimate, not on the truth, and drawn
 * true to scale: it shows what the filter believes, which can be wrong.
 */
export function createEllipses(options: LayerOptions): SceneLayer {
  const object = new Group();
  object.name = "ellipses";
  const parts = FILTERS.filter((id) => options.methods.includes(id)).map((id) => ({ id, part: new FilterEllipse(id) }));
  for (const { part } of parts) object.add(part.object);

  return {
    object,
    setResult(result: RunResult | null) {
      for (const { id, part } of parts) part.setRun(result?.methods[id].run ?? null);
      if (!result) for (const { part } of parts) part.object.visible = false;
    },
    update(frame) {
      const { showEllipses, visible } = frame.state;
      if (showEllipses) frame.camera.updateMatrixWorld();
      const watched = watchedFilter(frame.state.followed, options.methods);
      for (const { id, part } of parts) part.update(frame, showEllipses && visible[id], id === watched);
    },
    dispose() {
      object.removeFromParent();
      for (const { part } of parts) part.dispose();
    },
  };
}
