import { Vector3 } from "three";

/**
 * Where things stand on the test track, in world meters (x east, y north).
 *
 * The true path is fixed by SEGMENTS in tools/generate_scenario.py: it starts
 * at (0, 0), stays within x 0..72 and y 0..31.2, and ends at (72.0, 24.2).
 * The apron leaves about 50 m around that box for estimates that drift, and
 * every prop stands clear of the path and of the default dead-reckoning drift
 * toward the north.
 */
export const APRON = { x0: -58, x1: 132, y0: -56, y1: 88, cornerM: 22 } as const;

export const MAST = { x: -11, y: 8.5 } as const;

/** One end of the painted 10 m scale bar, clear of the default first spike. */
export const SCALE_BAR = { x: 11, y: -7.5 } as const;

export interface Placement {
  x: number;
  y: number;
  /** Counterclockwise from world +x, radians. */
  yaw: number;
}

/** A line of cones south of the first bend, and a few round the mast. */
export const CONES: readonly Placement[] = [
  ...[40, 45, 50, 55, 60, 65].map((x, i) => ({ x, y: -10, yaw: i * 0.7 })),
  ...[
    [-13.6, 6.2],
    [-8.4, 6.2],
    [-8, 12.2],
    [-13.8, 11.4],
  ].map(([x, y], i) => ({ x: x!, y: y!, yaw: 0.2 + i })),
  { x: 82, y: 14, yaw: 0.3 },
  { x: 82, y: 19, yaw: 1.1 },
  { x: 82, y: 24, yaw: 0.6 },
];

export const BARRIER_LENGTH_M = 2.4;

/** Rows of low barriers near the apron edges, well outside the action. */
export const BARRIERS: readonly Placement[] = [
  ...row(8, -34, 0, 9),
  ...row(46, -34, 0, 9),
  ...row(-34, -6, Math.PI / 2, 8),
  ...row(-34, 26, Math.PI / 2, 8),
  ...row(108, 0, Math.PI / 2, 14),
  ...row(20, 73, 0, 12),
];

function row(x: number, y: number, yaw: number, count: number): Placement[] {
  const step = BARRIER_LENGTH_M + 0.12;
  return Array.from({ length: count }, (_, i) => ({
    x: x + Math.cos(yaw) * step * i,
    y: y + Math.sin(yaw) * step * i,
    yaw: yaw + 0.012 * Math.sin(i * 2.3),
  }));
}

/** Unit vector toward the sun in three.js axes: southwest, 50 degrees up. */
export const TO_SUN = new Vector3(-0.42, 0.77, 0.48).normalize();

/** Ground shift (dx, dy) per meter of height for a shadow under this sun. */
export const SHADOW_SHIFT = [-TO_SUN.x / TO_SUN.y, TO_SUN.z / TO_SUN.y] as const;

/** Repeatable pseudo-random numbers in [0, 1) for decoration only. */
export function decorRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function canvas2d(width: number, height: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("this browser cannot create a 2D canvas");
  return [canvas, context];
}
