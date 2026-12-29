/**
 * Camera geometry with no three.js or DOM in it. Everything is in world
 * coordinates: x east, y north, h up, meters and radians.
 */

/** Vertical field of view for every camera, in radians. */
export const FOV = (36 * Math.PI) / 180;
const TAN = Math.tan(FOV / 2);

/** A camera that looks at a point near the ground. */
export interface Pose {
  /** Point the camera looks at. */
  x: number;
  y: number;
  h: number;
  /** Natural log of the camera distance, so easing zooms evenly. */
  logDistance: number;
  /** Direction from the target to the camera, counterclockwise from +x. */
  azimuth: number;
  /** Angle from straight up: 0 looks straight down, pi/2 is level. */
  polar: number;
  /** Where the target lands, in CSS pixels right of and below the pane center. */
  shiftX: number;
  shiftY: number;
}

const FIELDS = ["x", "y", "h", "logDistance", "azimuth", "polar", "shiftX", "shiftY"] as const;

/** The part of a pane that panels leave free, as seen by the camera. */
export interface Lens {
  /** Pane height in CSS pixels. */
  height: number;
  /** Half the free width and height less a margin, as tangents of the view angle. */
  tanX: number;
  tanY: number;
  shiftX: number;
  shiftY: number;
}

export interface Insets {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** Framing keeps this share of the free area clear at each edge. */
const MARGIN = 0.035;

/** Insets that would leave less than 45% of a side are scaled down to fit. */
export function lensFor(width: number, height: number, insets: Insets): Lens {
  const fit = (size: number, a: number, b: number) => {
    const scale = Math.min(1, (0.55 * size) / Math.max(1, a + b));
    return { free: size - (a + b) * scale, shift: ((a - b) / 2) * scale };
  };
  const across = fit(width, insets.left, insets.right);
  const down = fit(height, insets.top, insets.bottom);
  return {
    height,
    tanX: (TAN * (1 - 2 * MARGIN) * across.free) / height,
    tanY: (TAN * (1 - 2 * MARGIN) * down.free) / height,
    shiftX: across.shift,
    shiftY: down.shift,
  };
}

/**
 * The same view with room kept clear at each edge, in CSS pixels. At most 40%
 * of a side is given up, so a small pane still shows its subject.
 */
export function padLens(lens: Lens, room: Insets): Lens {
  const perPx = (2 * TAN) / lens.height;
  const pad = (tan: number, a: number, b: number) => {
    const scale = Math.min(1, (0.4 * tan) / Math.max(1e-9, ((a + b) / 2) * perPx));
    return { tan: tan - ((a + b) / 2) * perPx * scale, shift: ((a - b) / 2) * scale };
  };
  const across = pad(lens.tanX, room.left, room.right);
  const down = pad(lens.tanY, room.top, room.bottom);
  return {
    height: lens.height,
    tanX: across.tan,
    tanY: down.tan,
    shiftX: lens.shiftX + across.shift,
    shiftY: lens.shiftY + down.shift,
  };
}

const wrap = (angle: number) => angle - 2 * Math.PI * Math.floor((angle + Math.PI) / (2 * Math.PI));

/** base + weight * offset, field by field. */
export function addPose(base: Pose, offset: Pose, weight = 1): Pose {
  const out = { ...base };
  for (const key of FIELDS) out[key] += weight * offset[key];
  return out;
}

/** a - b, turning the short way round. */
export function subtractPose(a: Pose, b: Pose): Pose {
  const out = { ...a };
  for (const key of FIELDS) out[key] -= b[key];
  out.azimuth = wrap(out.azimuth);
  return out;
}

/** Roughly how visible an offset is. Below about 0.001 it is not. */
export function poseSize(offset: Pose, logDistance: number): number {
  const reach = Math.exp(logDistance);
  return Math.max(
    Math.hypot(offset.x, offset.y, offset.h) / reach,
    Math.abs(offset.logDistance),
    Math.abs(offset.azimuth),
    Math.abs(offset.polar),
    Math.hypot(offset.shiftX, offset.shiftY) / 1000,
  );
}

export type Vec = readonly [x: number, y: number, h: number];

const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function axes(azimuth: number, polar: number): { right: Vec; up: Vec; forward: Vec } {
  const [ca, sa, cp, sp] = [Math.cos(azimuth), Math.sin(azimuth), Math.cos(polar), Math.sin(polar)];
  return {
    right: [-sa, ca, 0],
    up: [-cp * ca, -cp * sa, sp],
    forward: [-sp * ca, -sp * sa, -cp],
  };
}

export function cameraPosition(pose: Pose): Vec {
  const { forward } = axes(pose.azimuth, pose.polar);
  const d = Math.exp(pose.logDistance);
  return [pose.x - d * forward[0], pose.y - d * forward[1], pose.h - d * forward[2]];
}

/** How far in front of the camera a point is, in meters. */
export function depthOf(pose: Pose, point: Vec): number {
  const eye = cameraPosition(pose);
  return dot([point[0] - eye[0], point[1] - eye[1], point[2] - eye[2]], axes(pose.azimuth, pose.polar).forward);
}

/** CSS pixels covered by one meter at this depth. */
export const pxPerMeterAt = (depthM: number, lens: Lens) => lens.height / (2 * TAN * depthM);

/**
 * The closest camera at this angle that keeps every point inside the free part
 * of the pane. Each screen edge gives one plane through the camera, so the
 * answer is exact: no search.
 */
export function framePoints(points: readonly Vec[], azimuth: number, polar: number, lens: Lens): Pose {
  const { right, up, forward } = axes(azimuth, polar);
  // The tightest offset of each edge plane: +-side - tan * depth.
  const edge = { right: -Infinity, left: -Infinity, top: -Infinity, bottom: -Infinity };
  for (const p of points) {
    const [a, b, depth] = [dot(p, right), dot(p, up), dot(p, forward)];
    edge.right = Math.max(edge.right, a - lens.tanX * depth);
    edge.left = Math.max(edge.left, -a - lens.tanX * depth);
    edge.top = Math.max(edge.top, b - lens.tanY * depth);
    edge.bottom = Math.max(edge.bottom, -b - lens.tanY * depth);
  }
  const a = (edge.right - edge.left) / 2;
  const b = (edge.top - edge.bottom) / 2;
  const depth = -Math.max((edge.right + edge.left) / (2 * lens.tanX), (edge.top + edge.bottom) / (2 * lens.tanY));
  const eye = [0, 1, 2].map((i) => a * right[i]! + b * up[i]! + depth * forward[i]!);
  // Follow the center ray to the ground to find what the camera looks at.
  const distance = Math.max(1, eye[2]! / -forward[2]);
  return {
    x: eye[0]! + distance * forward[0],
    y: eye[1]! + distance * forward[1],
    h: 0,
    logDistance: Math.log(distance),
    azimuth,
    polar,
    shiftX: lens.shiftX,
    shiftY: lens.shiftY,
  };
}

/** Points on the edge of a disc lying on the ground. */
export function disc(x: number, y: number, radius: number): Vec[] {
  return Array.from({ length: 16 }, (_, i) => {
    const a = (i / 8) * Math.PI;
    return [x + radius * Math.cos(a), y + radius * Math.sin(a), 0] as const;
  });
}

/**
 * Where the ray through a screen point meets the ground, or null when it
 * misses or lands so far off that dragging it would throw the camera away.
 * px and py are CSS pixels right of and below the pane center.
 */
export function groundAt(pose: Pose, lens: Lens, px: number, py: number): { x: number; y: number } | null {
  const { right, up, forward } = axes(pose.azimuth, pose.polar);
  const scale = (2 * TAN) / lens.height;
  const a = (px - pose.shiftX) * scale;
  const b = -(py - pose.shiftY) * scale;
  const ray = [0, 1, 2].map((i) => forward[i]! + a * right[i]! + b * up[i]!);
  const eye = cameraPosition(pose);
  if (ray[2]! >= -1e-3) return null;
  const reach = eye[2] / -ray[2]!;
  if (reach > 4 * Math.exp(pose.logDistance)) return null;
  return { x: eye[0] + reach * ray[0]!, y: eye[1] + reach * ray[1]! };
}

/** Camera limits: never under the ground, never far from the test track. */
const REACH = { min: 4, max: 260 };
const EYE_MIN_M = 0.9;
const POLAR_MAX = (84 * Math.PI) / 180;

export function limitPose(pose: Pose, area: { x0: number; x1: number; y0: number; y1: number }): Pose {
  const distance = Math.min(REACH.max, Math.max(REACH.min, Math.exp(pose.logDistance)));
  const lowest = Math.acos(Math.min(1, Math.max(0, (EYE_MIN_M - pose.h) / distance)));
  return {
    ...pose,
    x: Math.min(area.x1, Math.max(area.x0, pose.x)),
    y: Math.min(area.y1, Math.max(area.y0, pose.y)),
    logDistance: Math.log(distance),
    polar: Math.min(POLAR_MAX, lowest, Math.max(0, pose.polar)),
  };
}
