import {
  Color,
  DoubleSide,
  DynamicDrawUsage,
  Float32BufferAttribute,
  Group,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  Mesh,
  ShaderMaterial,
  Vector3,
} from "three";
import type { MethodId, RunResult } from "../core/contract.ts";
import { DURATION_US, GPS_STATUS } from "../core/contract.ts";
import { covarianceEllipse } from "../core/ellipse.ts";
import { GPS_STEP_US } from "../core/scenario.ts";
import { IDENTITY } from "../ui/identity.ts";
import type { FrameContext, LayerOptions, SceneLayer } from "./layer.ts";
import { toScene } from "./layer.ts";
import { lastAtOrBefore, watchedFilter } from "./robot-gps.ts";
import type { Placed } from "./robot-label.ts";
import { HEIGHT, Label, overlap } from "./robot-label.ts";

const MAX_FIXES = DURATION_US / GPS_STEP_US + 1;

const PAINT = "#ffffff";
const WORN_PAINT = "#d3d6da";
/** The red the robot uses for a rejected fix, light enough for tarmac. */
const REJECTED = "#ff5c50";
const CASING = "#26282b";

/** How long the residual and the gate stay after a fix, in recording time. */
const SHOW_S = 0.8;
/**
 * One tick and one gap along the gate, in meters, within the count limits. The
 * ticks are short so that the gate never passes for the dashed 95% ellipse.
 */
const GATE_PERIOD_M = 0.45;
const GATE_PAINTED = 0.25;
const GATE_DASHES = { min: 28, max: 320 };
/** From the gate to its sign, and from the sign's middle to the pane edge. */
const SIGN_GAP_PX = 9;
const SIGN_EDGE_PX = 20;
/** Just above the painted paths. */
const LINE_Y = 0.06;

/** Shape of one mark. The numbers are read by the shader below. */
const MARK = { received: 0, accepted: 1, rejected: 2, removed: 3 } as const;

/** GPS fixes: accepted, rejected, offset and missing. The gate's sign avoids `signs`. */
export function createFixes(options: LayerOptions, signs: Placed): SceneLayer {
  const object = new Group();
  object.name = "fixes";
  object.visible = false;
  const marks = new Marks();
  const lines = new Lines(GATE_DASHES.max + 3);
  const gateLabel = new Label(40);
  object.add(marks.mesh, lines.mesh, gateLabel.sprite);

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const labelAt = new Vector3();
  const labelTarget = new Vector3();
  const onScreen = new Vector3();
  let result: RunResult | null = null;
  let shownFor: MethodId | null | undefined;
  let labelThreshold = NaN;
  let disposed = false;

  document.fonts.ready.then(
    () => {
      if (!disposed && Number.isFinite(labelThreshold)) gateLabel.draw();
    },
    () => undefined, // The fallback font is already on the sign.
  );

  /** What the watched filter did with its newest fix. */
  const drawDecision = (run: RunResult, watched: MethodId, frame: FrameContext, nowUs: number) => {
    const { gps } = run.methods[watched].run;
    const i = lastAtOrBefore(gps.count, (k) => gps.tUs[k]!, nowUs);
    if (i < 0) return;
    const ageS = Math.max(0, (nowUs - gps.tUs[i]!) / 1e6);
    if (ageS >= SHOW_S) return;
    const alpha = Math.min(1, (SHOW_S - ageS) / 0.3);

    // The residual r = z - Hx runs from the predicted position to the fix.
    const [px, py] = [gps.pre[i * 6]!, gps.pre[i * 6 + 1]!];
    const [rx, ry] = [gps.rx[i]!, gps.ry[i]!];
    const length = Math.hypot(rx, ry);
    const rejected = gps.status[i] === GPS_STATUS.REJECTED;
    if (length > 1e-6) {
      // Thinner and grayer than the truth line when the fix was used.
      const color = rejected ? REJECTED : WORN_PAINT;
      const style = { width: rejected ? 2.6 : 2, alpha, casing: alpha };
      const barb = { ...style, casing: 0 };
      const [ux, uy] = [rx / length, ry / length];
      const at = (along: number, across = 0) =>
        toScene(px + ux * along - uy * across, py + uy * along + ux * across, LINE_Y);
      // Stop short of the mark so the arrow does not hide its shape.
      const tip = Math.max(0.5 * length, length - marks.reachAt(gps.tUs[i]!, ageS, frame));
      const head = Math.min(0.5, 0.45 * tip);
      lines.add(at(0), at(tip), color, style);
      lines.add(at(tip - head, 0.55 * head), at(tip), color, barb);
      lines.add(at(tip - head, -0.55 * head), at(tip), color, barb);
    }

    const threshold = gps.threshold[i]!;
    if (watched !== "gated" || !Number.isFinite(threshold)) return;
    // Fixes inside r' S^-1 r = threshold are accepted, so this is the gate.
    const { major, minor, angle } = covarianceEllipse(gps.s00[i]!, gps.s01[i]!, gps.s11[i]!, threshold);
    const outline = ellipseDashes(px, py, major, minor, angle);
    const style = { width: 1.5, alpha: 0.6 * alpha, casing: 0.5 * alpha };
    for (let k = 0; k < outline.length; k += 2) lines.add(outline[k]!, outline[k + 1]!, IDENTITY.gated.onTarmac, style);
    // While driving, the sign is worth its space only when the gate shut.
    if (rejected || !frame.state.playing) placeGateLabel(threshold, outline, alpha, frame);
  };

  const placeGateLabel = (threshold: number, outline: readonly Point[], alpha: number, frame: FrameContext) => {
    const { camera, width, height, insets, dt, state } = frame;
    if (threshold !== labelThreshold) {
      labelThreshold = threshold;
      // Chi-square with 2 degrees of freedom: probability inside is 1 - exp(-t / 2).
      const percent = Number((100 * (1 - Math.exp(-threshold / 2))).toFixed(1));
      gateLabel.draw([{ text: `Gate, nominal ${percent}%`, fill: CASING, ink: "#ffffff" }]);
    }
    // Hang the sign on the right-hand end of the outline as seen on screen, or
    // on the part nearest to that end which is in view and clear of other signs.
    const room = gateLabel.widthPx + 2 * SIGN_GAP_PX;
    let [first, last, best] = [Infinity, -Infinity, -Infinity];
    for (const p of outline) {
      onScreen.set(...p).project(camera);
      const x = ((onScreen.x + 1) / 2) * width;
      const y = ((1 - onScreen.y) / 2) * height;
      if (Math.abs(onScreen.z) > 1 || x < insets.left || x > width - insets.right - room) continue;
      if (y < insets.top + SIGN_EDGE_PX || y > height - insets.bottom - SIGN_EDGE_PX) continue;
      first = Math.min(first, x);
      last = Math.max(last, x);
      if (x <= best) continue;
      const left = x + SIGN_GAP_PX;
      const box = { left, right: left + gateLabel.widthPx, top: y - HEIGHT / 2, bottom: y + HEIGHT / 2 };
      if (signs.some((sign) => overlap(box, sign) > 0)) continue;
      best = x;
      labelTarget.set(...p);
    }
    // Too small, or not in view at all.
    if (last - first < 70 || best === -Infinity || width < 480) return;
    const glide = state.playing && !reducedMotion.matches && labelAt.distanceTo(labelTarget) < 3;
    labelAt.lerp(labelTarget, glide ? 1 - Math.exp(-8 * dt) : 1);
    gateLabel.place(labelAt, "right", SIGN_GAP_PX, frame, signs);
    gateLabel.sprite.material.opacity *= alpha;
  };

  return {
    object,

    setResult(next) {
      result = next;
      shownFor = undefined;
      object.visible = false;
    },

    update(frame) {
      const { state, timeS } = frame;
      object.visible = result !== null && state.showGps;
      if (!result || !object.visible) return;
      frame.camera.updateMatrixWorld();

      const watched = watchedFilter(state.followed, options.methods);
      if (watched !== shownFor) {
        shownFor = watched;
        marks.fill(result, watched);
      }
      const moving = !reducedMotion.matches;
      marks.setFrame(frame, moving);

      // Half a microsecond of slack absorbs rounding from seconds.
      const nowUs = timeS * 1e6 + 0.5;
      lines.begin();
      gateLabel.sprite.visible = false;
      if (watched && watched !== "dr" && state.visible[watched]) drawDecision(result, watched, frame, nowUs);
      lines.finish(frame);
    },

    dispose() {
      disposed = true;
      object.removeFromParent();
      marks.dispose();
      lines.dispose();
      gateLabel.dispose();
    },
  };
}

type Point = [number, number, number];

const viewPoint = new Vector3();

/** Meters covered by one CSS pixel at a scene point. */
function metersPerPx(point: Vector3, { camera, height }: FrameContext): number {
  const p = camera.projectionMatrix.elements;
  const depth = -viewPoint.copy(point).applyMatrix4(camera.matrixWorldInverse).z;
  return (2 * (p[11] === 0 ? 1 : Math.max(0.01, depth))) / (Math.max(1, height) * p[5]!);
}

/** Start and end of each dash, equally long along the outline. */
function ellipseDashes(x: number, y: number, major: number, minor: number, angle: number): Point[] {
  const steps = 360;
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  const at = (turn: number): Point => {
    const [a, b] = [major * Math.cos(turn), minor * Math.sin(turn)];
    return toScene(x + a * c - b * s, y + a * s + b * c, LINE_Y);
  };
  const run = new Float64Array(steps + 1);
  let last = at(0);
  for (let i = 1; i <= steps; i++) {
    const next = at((2 * Math.PI * i) / steps);
    run[i] = run[i - 1]! + Math.hypot(next[0] - last[0], next[2] - last[2]);
    last = next;
  }
  const dashes = Math.min(GATE_DASHES.max, Math.max(GATE_DASHES.min, Math.round(run[steps]! / GATE_PERIOD_M)));
  const points: Point[] = [];
  let i = 0;
  for (let k = 0; k < 2 * dashes; k++) {
    const along = ((Math.floor(k / 2) + (k % 2) * GATE_PAINTED) / dashes) * run[steps]!;
    while (i < steps - 1 && run[i + 1]! < along) i++;
    const f = (along - run[i]!) / Math.max(1e-12, run[i + 1]! - run[i]!);
    points.push(at((2 * Math.PI * (i + f)) / steps));
  }
  return points;
}

/** Corners of a square from -1 to 1, repeated for every instance. */
function instancedSquare(): InstancedBufferGeometry {
  const geometry = new InstancedBufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
  geometry.setIndex([0, 1, 2, 0, 2, 3]);
  geometry.instanceCount = 0;
  return geometry;
}

/** Meters per CSS pixel at a view-space depth, the same for both camera types. */
const METERS_PER_PX = /* glsl */ `
  uniform float uHeight;
  float metersPerPx(float viewZ) {
    float w = projectionMatrix[2][3] == 0.0 ? 1.0 : max(0.01, -viewZ);
    return 2.0 * w / (uHeight * projectionMatrix[1][1]);
  }
`;

const MARK_RADIUS_M = 0.25;
const MARK_MIN_PX = 4;
/** Distant crosses are drawn this much larger, so a rejection never gets lost. */
const MARK_REJECTED_SCALE = 1.3;
/** Marks older than this lose their dot, except up close. */
const DOT_S = 6;
/** A new mark lands this much larger and settles. */
const LAND_GROWTH = 0.6;
const SETTLE_S = 0.35;

/**
 * Every fix as one instanced ground square whose shape is drawn from distances
 * in the shader. The playhead is a uniform, so scrubbing moves no buffers.
 */
class Marks {
  readonly mesh: Mesh<InstancedBufferGeometry, ShaderMaterial>;
  private readonly at = new InstancedBufferAttribute(new Float32Array(3 * MAX_FIXES), 3);
  private readonly shape = new InstancedBufferAttribute(new Float32Array(3 * MAX_FIXES), 3);

  constructor() {
    const geometry = instancedSquare();
    geometry.setAttribute("aAt", this.at);
    geometry.setAttribute("aShape", this.shape);
    const material = new ShaderMaterial({
      transparent: true,
      depthWrite: false,
      toneMapped: false,
      uniforms: {
        uTime: { value: 0 },
        uHeight: { value: 1 },
        uMotion: { value: 1 },
        uDots: { value: 1 },
        uPaint: { value: new Color(PAINT) },
        uWorn: { value: new Color(WORN_PAINT) },
        uRejected: { value: new Color(REJECTED) },
        uCasing: { value: new Color(CASING) },
      },
      vertexShader: MARK_VERTEX,
      fragmentShader: MARK_FRAGMENT,
    });
    this.mesh = new Mesh(geometry, material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 7;
  }

  /** Works out every mark's shape for one filter, or neutral marks for null. */
  fill(result: RunResult, watched: MethodId | null): void {
    const { fixes, spec } = result.recording;
    const gps = watched && watched !== "dr" ? result.methods[watched].run.gps : null;
    let row = 0;
    fixes.forEach(({ tUs, x, y, kind }, i) => {
      let mark: number = kind === "removed" ? MARK.removed : MARK.received;
      if (gps) {
        while (row < gps.count && gps.tUs[row]! < tUs) row++;
        if (gps.tUs[row] === tUs && gps.status[row] === GPS_STATUS.ACCEPTED) mark = MARK.accepted;
        if (gps.tUs[row] === tUs && gps.status[row] === GPS_STATUS.REJECTED) mark = MARK.rejected;
      }
      const offset = kind === "offset" ? spec.offsets.find((o) => o.startUs <= tUs && tUs < o.endUs) : undefined;
      const size = offset ? Math.hypot(offset.dx, offset.dy) : 0;
      this.at.setXYZ(i, x, y, tUs / 1e6);
      // The arrow points back to where the fix would have been without the fault.
      this.shape.setXYZ(i, mark, size > 0 ? -offset!.dx / size : 0, size > 0 ? -offset!.dy / size : 0);
    });
    this.at.needsUpdate = this.shape.needsUpdate = true;
    this.mesh.geometry.instanceCount = fixes.length;
  }

  setFrame({ timeS, height, state }: FrameContext, moving: boolean): void {
    const { uTime, uHeight, uMotion, uDots } = this.mesh.material.uniforms;
    uTime!.value = timeS;
    uHeight!.value = Math.max(1, height);
    uMotion!.value = moving ? 1 : 0;
    uDots!.value = state.camera === "chase" ? 1 : 0;
  }

  /** Clear distance to keep from the middle of the fix at tUs, in meters. */
  reachAt(tUs: number, ageS: number, frame: FrameContext): number {
    const i = Math.round(tUs / GPS_STEP_US);
    const point = new Vector3(...toScene(this.at.getX(i), this.at.getY(i)));
    const large = this.shape.getX(i) === MARK.rejected ? MARK_REJECTED_SCALE : 1;
    const radius = Math.max(MARK_RADIUS_M, large * MARK_MIN_PX * metersPerPx(point, frame));
    const pointer = Math.hypot(this.shape.getY(i), this.shape.getZ(i)) > 0.5;
    const fresh = Math.max(0, 1 - ageS / SETTLE_S);
    return (pointer ? 2.35 : 1.4) * radius * (1 + LAND_GROWTH * this.mesh.material.uniforms.uMotion!.value * fresh * fresh);
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}

const MARK_VERTEX = /* glsl */ `
  attribute vec3 aAt;
  attribute vec3 aShape;
  uniform float uTime;
  uniform float uMotion;
  varying vec2 vPoint;
  varying float vAge;
  varying vec3 vShape;
  ${METERS_PER_PX}
  void main() {
    // The slack covers float rounding when the playhead sits on a fix.
    vAge = max(0.0, uTime - aAt.z);
    vShape = aShape;
    vPoint = position.xy * 2.3;
    if (aAt.z > uTime + 5e-5) {
      gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
      return;
    }
    vec4 center = viewMatrix * modelMatrix * vec4(aAt.x, 0.05, -aAt.y, 1.0);
    bool plain = aShape.x < 1.5 || aShape.x > 2.5;
    float radius = max(${MARK_RADIUS_M}, (plain ? 1.0 : ${MARK_REJECTED_SCALE}) * ${MARK_MIN_PX.toFixed(1)} * metersPerPx(center.z));
    float fresh = max(0.0, 1.0 - vAge / ${SETTLE_S});
    radius *= 1.0 + ${LAND_GROWTH} * uMotion * fresh * fresh;
    vec2 ground = aAt.xy + vPoint * radius;
    gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(ground.x, 0.05, -ground.y, 1.0);
  }
`;

const MARK_FRAGMENT = /* glsl */ `
  uniform vec3 uPaint;
  uniform vec3 uWorn;
  uniform vec3 uRejected;
  uniform vec3 uCasing;
  uniform float uDots;
  varying vec2 vPoint;
  varying float vAge;
  varying vec3 vShape;

  float box(vec2 p, vec2 extent) {
    vec2 q = abs(p) - extent;
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
  }
  float cover(float d, float soft) { return 1.0 - smoothstep(-0.5 * soft, 0.5 * soft, d); }

  void main() {
    vec2 p = vPoint;
    float r = length(p);
    float d;
    vec3 color = uWorn;
    float alpha = mix(1.0, 0.28, smoothstep(0.6, ${DOT_S.toFixed(1)}, vAge));
    float casing = 0.7;
    if (vShape.x < 0.5) {
      // Received: a plain filled spot.
      d = r - 0.55;
    } else if (vShape.x < 1.5) {
      // Accepted: a ring, with a dot while it is new or seen up close.
      d = abs(r - 0.85) - 0.15;
      if (uDots > 0.5 || vAge < ${DOT_S.toFixed(1)}) d = min(d, r - 0.34);
    } else if (vShape.x < 2.5) {
      // Rejected: a cross.
      vec2 q = vec2(p.x + p.y, p.y - p.x) * 0.70711;
      d = min(box(q, vec2(1.15, 0.2)), box(q, vec2(0.2, 1.15)));
      color = uRejected;
      alpha = mix(1.0, 0.85, smoothstep(1.0, 12.0, vAge));
    } else {
      // Removed by an outage: a faint broken ring.
      vec2 q = abs(p);
      d = max(abs(r - 0.85) - 0.1, 0.24 - min(q.x, q.y));
      alpha = 0.42;
      casing = 0.0;
    }
    float arrow = 1e3;
    if (dot(vShape.yz, vShape.yz) > 0.5) {
      vec2 q = vec2(dot(p, vShape.yz), abs(dot(p, vec2(-vShape.z, vShape.y))));
      float head = max(1.55 - q.x, dot(q - vec2(2.15, 0.0), vec2(0.6, 0.8)));
      arrow = min(box(q - vec2(1.4, 0.0), vec2(0.25, 0.11)), head);
    }
    // Two distances kept apart so the arrow stays white on a red cross.
    float soft = max(length(vec2(dFdx(r), dFdy(r))), 1e-4) * 1.4;
    float whole = min(d, arrow);
    float body = cover(whole, soft);
    float edge = cover(whole - 0.13, soft) * casing;
    vec3 fill = arrow < d ? uPaint : color;
    float a = max(body, edge) * alpha;
    if (a < 0.01) discard;
    gl_FragColor = vec4(mix(uCasing, fill, body / max(body, edge)), a);
    #include <colorspace_fragment>
  }
`;

interface LineStyle {
  /** CSS pixels. */
  width: number;
  /** Opacity of the line itself. */
  alpha: number;
  /** Opacity of the dark edge that keeps lines readable over paint. */
  casing: number;
}

/** A few straight lines of fixed screen width, rewritten each frame. */
class Lines {
  readonly mesh: Mesh<InstancedBufferGeometry, ShaderMaterial>;
  private readonly start: InstancedBufferAttribute;
  private readonly end: InstancedBufferAttribute;
  private readonly color: InstancedBufferAttribute;
  private readonly style: InstancedBufferAttribute;
  private readonly scratch = new Color();
  private count = 0;

  constructor(capacity: number) {
    const geometry = instancedSquare();
    const attribute = (name: string, size: number) => {
      const values = new InstancedBufferAttribute(new Float32Array(size * capacity), size);
      values.setUsage(DynamicDrawUsage);
      geometry.setAttribute(name, values);
      return values;
    };
    this.start = attribute("aStart", 3);
    this.end = attribute("aEnd", 3);
    this.color = attribute("aColor", 3);
    this.style = attribute("aStyle", 3);
    const material = new ShaderMaterial({
      transparent: true,
      depthWrite: false,
      toneMapped: false,
      side: DoubleSide,
      uniforms: { uHeight: { value: 1 }, uCasing: { value: new Color(CASING) } },
      vertexShader: LINE_VERTEX,
      fragmentShader: LINE_FRAGMENT,
    });
    this.mesh = new Mesh(geometry, material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 8;
  }

  begin(): void {
    this.count = 0;
  }

  add(start: Point, end: Point, color: string, { width, alpha, casing }: LineStyle): void {
    const i = this.count;
    if (i >= this.start.count) return;
    this.count++;
    this.start.setXYZ(i, ...start);
    this.end.setXYZ(i, ...end);
    const { r, g, b } = this.scratch.set(color);
    this.color.setXYZ(i, r, g, b);
    this.style.setXYZ(i, width, alpha, casing);
  }

  finish({ height }: FrameContext): void {
    this.mesh.geometry.instanceCount = this.count;
    this.mesh.visible = this.count > 0;
    this.mesh.material.uniforms.uHeight!.value = Math.max(1, height);
    if (this.count === 0) return;
    for (const attribute of [this.start, this.end, this.color, this.style]) attribute.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}

const LINE_VERTEX = /* glsl */ `
  attribute vec3 aStart;
  attribute vec3 aEnd;
  attribute vec3 aColor;
  attribute vec3 aStyle;
  varying vec3 vColor;
  varying float vAlpha;
  varying float vCasing;
  varying float vAcross;
  varying float vHalf;
  ${METERS_PER_PX}
  void main() {
    vec4 a = viewMatrix * modelMatrix * vec4(aStart, 1.0);
    vec4 b = viewMatrix * modelMatrix * vec4(aEnd, 1.0);
    vec4 p = mix(a, b, 0.5 * position.x + 0.5);
    vec3 toEye = projectionMatrix[2][3] == 0.0 ? vec3(0.0, 0.0, 1.0) : normalize(-p.xyz);
    vec3 side = cross(b.xyz - a.xyz, toEye);
    float seen = length(side) / max(1e-6, length(b.xyz - a.xyz));
    side = seen > 1e-4 ? normalize(side) : vec3(0.0);
    vHalf = 0.5 * aStyle.x;
    vAcross = position.y * (vHalf + 1.75);
    p.xyz += side * vAcross * metersPerPx(p.z);
    gl_Position = projectionMatrix * p;
    // Compare depth 0.15 m nearer, so flat lines never sink into the ground.
    vec4 nearer = projectionMatrix * vec4(p.xyz + toEye * 0.15, 1.0);
    gl_Position.z = nearer.z / nearer.w * gl_Position.w;
    vColor = aColor;
    vAlpha = aStyle.y;
    vCasing = aStyle.z;
  }
`;

const LINE_FRAGMENT = /* glsl */ `
  uniform vec3 uCasing;
  varying vec3 vColor;
  varying float vAlpha;
  varying float vCasing;
  varying float vAcross;
  varying float vHalf;
  void main() {
    float d = abs(vAcross) - vHalf;
    float body = (1.0 - smoothstep(-0.5, 0.5, d)) * vAlpha;
    float edge = (1.0 - smoothstep(0.75, 1.75, d)) * vCasing * 0.75;
    float a = max(body, edge);
    if (a < 0.01) discard;
    gl_FragColor = vec4(mix(uCasing, vColor, body / a), a);
    #include <colorspace_fragment>
  }
`;
