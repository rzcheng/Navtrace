import { BufferAttribute, BufferGeometry, Color, Mesh, MeshBasicMaterial } from "three";
import type { Camera, OrthographicCamera, PerspectiveCamera } from "three";

/** Haze over the distant fields. The ground fades into exactly this color. */
export const HAZE_COLOR = 0xc5ceb9;

const ZENITH = new Color(0x8fb4d0);
const HORIZON = new Color(0xdde5e6);
const HAZE = new Color(HAZE_COLOR);
const DEGREE = Math.PI / 180;

/**
 * Sky, two soft lines of hills and a line of trees, as one mesh that travels
 * with whichever camera is drawing it. It is drawn first and without depth.
 * Below the horizon it leaves the scene background, which has the haze color.
 */
export function createSky(): { object: Mesh; dispose(): void } {
  const positions: number[] = [];
  const colors: number[] = [];
  const steps = 180;

  // A strip between two elevation angles, right round the horizon.
  const strip = (
    lower: (a: number) => number,
    upper: (a: number) => number,
    lowerColor: Color,
    upperColor: Color,
    segments: number,
  ) => {
    const put = (a: number, elevation: number, color: Color) => {
      const r = Math.cos(elevation);
      positions.push(r * Math.cos(a), Math.sin(elevation), r * Math.sin(a));
      colors.push(color.r, color.g, color.b);
    };
    for (let i = 0; i < segments; i++) {
      const a0 = (i / segments) * 2 * Math.PI;
      const a1 = ((i + 1) / segments) * 2 * Math.PI;
      put(a0, lower(a0), lowerColor);
      put(a0, upper(a0), upperColor);
      put(a1, lower(a1), lowerColor);
      put(a1, lower(a1), lowerColor);
      put(a0, upper(a0), upperColor);
      put(a1, upper(a1), upperColor);
    }
  };
  const level = (degrees: number) => () => degrees * DEGREE;

  const bands = [0, 4, 10, 20, 35, 55, 90];
  for (let i = 0; i + 1 < bands.length; i++) {
    const shade = (d: number) => HORIZON.clone().lerp(ZENITH, 1 - Math.exp(-d / 22));
    strip(level(bands[i]!), level(bands[i + 1]!), shade(bands[i]!), shade(bands[i + 1]!), 32);
  }
  // Whole-number frequencies so each outline closes on itself.
  const outline = (base: number, parts: [number, number, number][]) => (a: number) =>
    DEGREE * parts.reduce((sum, [k, size, phase]) => sum + size * Math.sin(k * a + phase), base);
  const low = level(-0.9);
  strip(level(0), outline(2.3, [[3, 0.7, 1], [7, 0.35, 2], [13, 0.15, 0]]), HORIZON, new Color(0xc3d2d6), steps);
  strip(level(0), outline(1.35, [[4, 0.4, 4], [9, 0.25, 1], [17, 0.1, 3]]), HORIZON, new Color(0xaebfb9), steps);
  strip(
    low,
    outline(0.62, [[5, 0.16, 2], [23, 0.1, 1], [61, 0.07, 0], [113, 0.05, 2]]),
    HAZE,
    new Color(0x93a68f),
    steps * 4,
  );

  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
  geometry.setAttribute("color", new BufferAttribute(new Float32Array(colors), 3));
  const material = new MeshBasicMaterial({
    vertexColors: true,
    fog: false,
    depthTest: false,
    depthWrite: false,
    side: 2,
  });
  const object = new Mesh(geometry, material);
  object.name = "sky";
  object.renderOrder = -100;
  object.frustumCulled = false;
  object.onBeforeRender = (_renderer, _scene, camera: Camera) => {
    const [x, y, z] = camera.matrixWorld.elements.slice(12, 15) as [number, number, number];
    const { far } = camera as PerspectiveCamera | OrthographicCamera;
    object.matrixWorld.makeScale(far / 2, far / 2, far / 2).setPosition(x, y, z);
  };
  return {
    object,
    dispose() {
      geometry.dispose();
      material.dispose();
    },
  };
}
