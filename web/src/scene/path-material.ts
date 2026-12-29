import { Color, ShaderMaterial, Vector2 } from "three";

/**
 * Widens a centre line into a flat ribbon lying in the ground plane.
 *
 * The width is chosen so the ribbon measures uWidthPx across on screen, or
 * uWidthM on the ground when that is larger. For a ground direction t with
 * normal n, J maps ground meters to pixels, and one meter along n covers
 * |J n x J t| / |J t| = |det J| / |J t| pixels across the drawn line.
 */
const VERTEX = /* glsl */ `
  attribute vec2 aTangent;
  attribute vec4 aAlong;
  uniform vec2 uHalfPane;
  uniform float uWidthPx;
  uniform float uWidthM;
  uniform float uThinPx;
  uniform float uTime;
  uniform float uHeight;
  varying float vSide;
  varying float vHalfPx;
  varying float vTime;
  varying float vDistance;
  varying float vKind;
  varying vec2 vGround;

  void main() {
    vTime = aAlong.y;
    vDistance = aAlong.z;
    vKind = aAlong.w;
    vSide = aAlong.x;

    mat4 toClip = projectionMatrix * modelViewMatrix;
    vec3 centre = vec3(position.x, uHeight, position.z);
    vec4 clip = toClip * vec4(centre, 1.0);
    vec2 normal = vec2(-aTangent.y, aTangent.x);

    // The newest half second is a little wider, so the eye finds the end.
    float head = smoothstep(uTime - 0.5, uTime, vTime);
    bool thin = vKind > 0.5;
    float px = thin ? uThinPx : uWidthPx * (1.0 + 0.25 * head);
    float halfM = thin ? 0.0 : 0.5 * uWidthM;
    float pxPerM = 1.0;
    if (clip.w > 0.05) {
      vec2 ndc = clip.xy / clip.w;
      vec2 jx = (toClip[0].xy - ndc * toClip[0].w) / clip.w * uHalfPane;
      vec2 jz = (toClip[2].xy - ndc * toClip[2].w) / clip.w * uHalfPane;
      float det = abs(jx.x * jz.y - jx.y * jz.x);
      pxPerM = max(det / max(length(jx * aTangent.x + jz * aTangent.y), 1e-6), 1e-4);
      // Seen edge-on a ground line would need endless width, so stop early.
      halfM = min(max(halfM, 0.5 * px / pxPerM), 0.02 * clip.w + 0.5 * uWidthM);
    }
    vHalfPx = halfM * pxPerM;
    centre.xz += normal * vSide * halfM;
    vGround = centre.xz;
    gl_Position = toClip * vec4(centre, 1.0);
  }
`;

/** Shared by both ribbons. */
const COMMON = /* glsl */ `
  uniform float uTime;
  uniform vec3 uColor;
  uniform vec2 uDash;
  varying float vSide;
  varying float vHalfPx;
  varying float vTime;
  varying float vDistance;
  varying float vKind;
  varying vec2 vGround;

  /** Paint coverage of the dash pattern: 1 in a dash, 0 in a gap. */
  float dashCoverage() {
    if (uDash.y == 0.0) return 1.0;
    float period = uDash.x + uDash.y;
    float at = mod(vDistance, period);
    float edge = at < uDash.x ? min(at, uDash.x - at) : -min(at - uDash.x, period - at);
    float pixel = max(fwidth(vDistance), 1e-5);
    float sharp = clamp(0.5 + edge / pixel, 0.0, 1.0);
    // Dashes too small to resolve turn into an even, lighter line.
    return mix(sharp, uDash.x / period, smoothstep(0.35, 0.7, pixel / period));
  }
`;

const ESTIMATE_FRAGMENT = /* glsl */ `
  ${COMMON}
  uniform vec3 uEdgeColor;
  uniform vec3 uGroundColor;
  uniform float uOpacity;

  void main() {
    if (vTime > uTime) discard;
    float inside = (1.0 - abs(vSide)) * vHalfPx;
    // A jump is always solid, even where it starts inside a gap.
    bool jump = vKind > 0.5 && vKind < 1.5;
    float coverage = jump ? 1.0 : dashCoverage();
    if (min(inside, coverage) <= 0.0) discard;

    // Older history sinks toward the tarmac color but stays opaque, so a
    // jump backwards over the ribbon never shows up as a brighter patch.
    float age = uTime - vTime;
    vec3 color = mix(uColor, uGroundColor, 0.42 * smoothstep(4.0, 22.0, age));
    color = mix(color, vec3(1.0), 0.4 * (1.0 - smoothstep(0.0, 0.7, age)));
    // A dark edge keeps the color readable where it crosses white paint.
    float edge = vKind > 0.5 ? 0.0 : (1.0 - smoothstep(0.6, 1.4, inside));
    color = mix(color, uEdgeColor, edge);
    gl_FragColor = vec4(color, uOpacity * coverage * smoothstep(0.0, 0.8, inside));
    #include <colorspace_fragment>
  }
`;

const TRUTH_FRAGMENT = /* glsl */ `
  ${COMMON}

  float hash(vec2 p) {
    vec3 q = fract(vec3(p.xyx) * 0.1031);
    q += dot(q, q.yzx + 33.33);
    return fract((q.x + q.y) * q.z);
  }
  float noise(vec2 p) {
    vec2 cell = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(hash(cell), hash(cell + vec2(1.0, 0.0)), f.x),
      mix(hash(cell + vec2(0.0, 1.0)), hash(cell + vec2(1.0, 1.0)), f.x),
      f.y
    );
  }

  void main() {
    float inside = (1.0 - abs(vSide)) * vHalfPx;
    // Chips a few centimeters wide, averaged out once they are below a pixel.
    vec2 grain = vGround * 26.0;
    float detail = 1.0 - smoothstep(0.4, 1.2, max(fwidth(grain.x), fwidth(grain.y)));
    float chips = mix(0.5, noise(grain) * 0.65 + noise(grain * 2.7) * 0.35, detail);
    float fresh = 0.97 - 0.2 * smoothstep(0.6, 0.85, chips);
    float worn = dashCoverage() * (0.42 - 0.3 * smoothstep(0.35, 0.75, chips));
    float paint = vTime <= uTime ? fresh : worn;
    gl_FragColor = vec4(uColor, paint * smoothstep(0.0, 1.0, inside));
    #include <colorspace_fragment>
  }
`;

export interface RibbonOptions {
  color: string;
  /** Dash and gap in meters travelled. A zero gap means solid. */
  dash: readonly [number, number];
  heightM: number;
  /** Smallest width on the ground, for views close to the track. */
  widthM: number;
  kind: "truth" | "estimate";
}

export function ribbonMaterial(options: RibbonOptions): ShaderMaterial {
  return new ShaderMaterial({
    vertexShader: VERTEX,
    fragmentShader: options.kind === "truth" ? TRUTH_FRAGMENT : ESTIMATE_FRAGMENT,
    uniforms: {
      uHalfPane: { value: new Vector2(1, 1) },
      uWidthPx: { value: 4 },
      uWidthM: { value: options.widthM },
      uThinPx: { value: 2 },
      uTime: { value: 0 },
      uHeight: { value: options.heightM },
      uColor: { value: new Color(options.color) },
      uDash: { value: new Vector2(...options.dash) },
      uEdgeColor: { value: new Color("#26282b") },
      uGroundColor: { value: new Color("#4a4c50") },
      uOpacity: { value: 1 },
    },
    transparent: true,
    depthWrite: false,
    side: 2,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
    toneMapped: false,
  });
}
