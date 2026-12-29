import { BufferAttribute, BufferGeometry } from "three";
import type { MethodRun, Truth } from "../core/contract.ts";
import { GPS_STATUS, GRID_SIZE, GRID_STEP_US, STATE, STATE_SIZE } from "../core/contract.ts";

/**
 * Ribbons use every fifth grid sample (20 Hz, 7.5 cm of travel), plus the
 * exact positions just before and after each accepted GPS fix.
 */
const STRIDE = 5;

/** Neighbours on each side used for the ribbon's sideways direction only. */
const TANGENT_REACH = 3;

/** A move smaller than this at a GPS fix is not worth its own quad. */
const JUMP_MIN_M = 1e-4;

interface Point {
  x: number;
  y: number;
  timeS: number;
}

/** Read by the shader: a ribbon, a thin solid jump or a thin dashed tether. */
const KIND = { RIBBON: 0, JUMP: 1, TETHER: 2 } as const;

/** What the vertex shader needs to widen a centre line into a ribbon. */
class RibbonBuilder {
  private centre: number[] = [];
  private tangent: number[] = [];
  /** side (-1 or 1), time in s, distance in m, KIND. */
  private along: number[] = [];
  private index: number[] = [];

  private pair(p: Point, tx: number, ty: number, distance: number, kind: number): void {
    for (const side of [-1, 1]) {
      this.centre.push(p.x, 0, -p.y);
      this.tangent.push(tx, -ty);
      this.along.push(side, p.timeS, distance, kind);
    }
  }

  private quad(): void {
    const n = this.along.length / 4;
    this.index.push(n - 4, n - 3, n - 2, n - 2, n - 3, n - 1);
  }

  /** One unbroken stretch. Returns the distance travelled at its end. */
  stretch(points: readonly Point[], distance: number): number {
    if (points.length < 2) return distance;
    const last = points.length - 1;
    let [tx, ty] = [1, 0];
    for (let i = 0; i <= last; i++) {
      const p = points[i]!;
      // Positions stay exact. Only the edge direction is averaged, so
      // millimeter noise in a short step cannot fold the ribbon.
      const a = points[Math.max(0, i - TANGENT_REACH)]!;
      const b = points[Math.min(last, i + TANGENT_REACH)]!;
      const length = Math.hypot(b.x - a.x, b.y - a.y);
      if (length > 1e-6) [tx, ty] = [(b.x - a.x) / length, (b.y - a.y) / length];
      if (i > 0) distance += Math.hypot(p.x - points[i - 1]!.x, p.y - points[i - 1]!.y);
      this.pair(p, tx, ty, distance, KIND.RIBBON);
      if (i > 0) this.quad();
    }
    return distance;
  }

  /** One straight thin segment. */
  segment(from: Point, to: Point, kind: number): void {
    const length = Math.hypot(to.x - from.x, to.y - from.y);
    const [tx, ty] = [(to.x - from.x) / length, (to.y - from.y) / length];
    this.pair(from, tx, ty, 0, kind);
    this.pair(to, tx, ty, length, kind);
    this.quad();
  }

  build(): BufferGeometry {
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new BufferAttribute(new Float32Array(this.centre), 3));
    geometry.setAttribute("aTangent", new BufferAttribute(new Float32Array(this.tangent), 2));
    geometry.setAttribute("aAlong", new BufferAttribute(new Float32Array(this.along), 4));
    geometry.setIndex(this.index);
    return geometry;
  }
}

/** The whole true route as one ribbon. */
export function truthGeometry(truth: Truth): BufferGeometry {
  const points: Point[] = [];
  for (let i = 0; i < GRID_SIZE; i += STRIDE) {
    points.push({ x: truth.px[i]!, y: truth.py[i]!, timeS: truth.tUs[i]! / 1e6 });
  }
  const ribbon = new RibbonBuilder();
  ribbon.stretch(points, 0);
  return ribbon.build();
}

/** One estimate: stretches between GPS corrections, joined by straight jumps. */
export function estimateGeometry(run: MethodRun): BufferGeometry {
  // Where each accepted fix moved the estimate from, by grid sample.
  const before = new Map<number, Point>();
  const { gps } = run;
  for (let k = 0; k < gps.count; k++) {
    if (gps.status[k] !== GPS_STATUS.ACCEPTED) continue;
    const x = gps.pre[k * STATE_SIZE + STATE.PX]!;
    const y = gps.pre[k * STATE_SIZE + STATE.PY]!;
    if (!Number.isFinite(x + y)) continue;
    before.set(Math.round(gps.tUs[k]! / GRID_STEP_US), { x, y, timeS: gps.tUs[k]! / 1e6 });
  }

  const ribbon = new RibbonBuilder();
  let distance = 0;
  let points: Point[] = [];
  for (let i = 0; i < GRID_SIZE; i++) {
    const from = before.get(i);
    if (!from && i % STRIDE !== 0) continue;
    const here: Point = { x: run.px[i]!, y: run.py[i]!, timeS: (i * GRID_STEP_US) / 1e6 };
    if (from && Math.hypot(here.x - from.x, here.y - from.y) > JUMP_MIN_M) {
      points.push(from);
      distance = ribbon.stretch(points, distance);
      ribbon.segment(from, here, KIND.JUMP);
      points = [];
    }
    points.push(here);
  }
  ribbon.stretch(points, distance);
  return ribbon.build();
}

/** A single quad whose two ends move every frame. */
export class TetherGeometry {
  readonly geometry: BufferGeometry;

  constructor() {
    const ribbon = new RibbonBuilder();
    ribbon.segment({ x: 0, y: 0, timeS: 0 }, { x: 1, y: 0, timeS: 0 }, KIND.TETHER);
    this.geometry = ribbon.build();
  }

  /** Returns the length in meters. */
  place(fromX: number, fromY: number, toX: number, toY: number): number {
    const length = Math.hypot(toX - fromX, toY - fromY);
    if (length === 0) return 0;
    const centre = this.geometry.getAttribute("position") as BufferAttribute;
    const tangent = this.geometry.getAttribute("aTangent") as BufferAttribute;
    const along = this.geometry.getAttribute("aAlong") as BufferAttribute;
    for (let i = 0; i < 4; i++) {
      centre.setXYZ(i, i < 2 ? fromX : toX, 0, i < 2 ? -fromY : -toY);
      tangent.setXY(i, (toX - fromX) / length, -(toY - fromY) / length);
      along.setZ(i, i < 2 ? 0 : length);
    }
    along.needsUpdate = true;
    centre.needsUpdate = true;
    tangent.needsUpdate = true;
    return length;
  }
}
