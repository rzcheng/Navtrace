import {
  CanvasTexture,
  LinearMipmapLinearFilter,
  Mesh,
  MeshLambertMaterial,
  NoColorSpace,
  PlaneGeometry,
  RepeatWrapping,
  Vector2,
  Vector3,
} from "three";
import type { BufferGeometry, Matrix4 } from "three";
import { APRON, BARRIERS, CONES, MAST, SHADOW_SHIFT, canvas2d, decorRandom } from "./environment-layout.ts";
import { barrierGeometry, coneGeometry, mastGeometry, placementMatrix } from "./environment-props.ts";

const WIDTH_M = APRON.x1 - APRON.x0;
const HEIGHT_M = APRON.y1 - APRON.y0;
const GROUND_M = 2600;

/** One tile of surface detail: red aggregate, green grass, blue paint wear. */
function detailTexture(): CanvasTexture {
  const size = 512;
  const [canvas, context] = canvas2d(size, size);
  const random = decorRandom(11);
  // Smooth noise that wraps at the tile edge: a random lattice, interpolated.
  const noise = (cells: number) => {
    const lattice = Float32Array.from({ length: cells * cells }, random);
    const at = (x: number, y: number) => lattice[(y % cells) * cells + (x % cells)]!;
    return (px: number, py: number) => {
      const x = (px * cells) / size;
      const y = (py * cells) / size;
      const x0 = Math.floor(x);
      const y0 = Math.floor(y);
      const u = (x - x0) ** 2 * (3 - 2 * (x - x0));
      const v = (y - y0) ** 2 * (3 - 2 * (y - y0));
      return (
        (at(x0, y0) * (1 - u) + at(x0 + 1, y0) * u) * (1 - v) +
        (at(x0, y0 + 1) * (1 - u) + at(x0 + 1, y0 + 1) * u) * v
      );
    };
  };
  const stones = noise(200);
  const patches = noise(9);
  const clumps = noise(40);
  const blades = noise(150);
  const wear = noise(90);
  const wearWide = noise(14);
  const image = context.createImageData(size, size);
  for (let i = 0, y = 0; y < size; y++) {
    for (let x = 0; x < size; x++, i += 4) {
      const stone = stones(x, y);
      const chip = stone > 0.86 ? (stone - 0.86) * 2.2 : 0;
      const grain = random() - 0.5;
      image.data[i] = 255 * (0.36 + 0.2 * stone + chip + 0.16 * grain + 0.05 * (patches(x, y) - 0.5));
      image.data[i + 1] = 255 * (0.5 * clumps(x, y) + 0.35 * blades(x, y) + 0.15 * random());
      image.data[i + 2] = 255 * Math.min(1, 0.55 * wear(x, y) + 0.45 * wearWide(x, y) + 0.12 * grain);
      image.data[i + 3] = 255;
    }
  }
  context.putImageData(image, 0, 0);
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = NoColorSpace;
  texture.wrapS = texture.wrapT = RepeatWrapping;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.anisotropy = 1;
  return texture;
}

/** Convex outline of a set of ground points, for painting a prop's shadow. */
function hull(points: [number, number][]): [number, number][] {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (list: [number, number][]) => {
    const out: [number, number][] = [];
    for (const p of list) {
      while (out.length > 1) {
        const [a, b] = [out[out.length - 2]!, out[out.length - 1]!];
        if ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]) > 0) break;
        out.pop();
      }
      out.push(p);
    }
    return out.slice(0, -1);
  };
  return [...half(sorted), ...half(sorted.reverse())];
}

/**
 * One gray picture of the whole apron: paving lanes, repairs, sealed cracks,
 * tyre marks and prop shadows. Mid gray leaves the surface unchanged.
 */
function apronTexture(): CanvasTexture {
  const width = 2048;
  const scale = width / WIDTH_M;
  const height = Math.round(HEIGHT_M * scale);
  const [canvas, context] = canvas2d(width, height);
  const random = decorRandom(5);
  const between = (a: number, b: number) => a + (b - a) * random();
  context.fillStyle = "rgb(128,128,128)";
  context.fillRect(0, 0, width, height);
  // From here on, draw in world meters with y up.
  context.setTransform(scale, 0, 0, -scale, -APRON.x0 * scale, APRON.y1 * scale);
  const gray = (value: number, alpha: number) => `rgba(${value},${value},${value},${alpha})`;

  // Paving lanes, laid west to east, 6 m wide, each a slightly different mix.
  for (let y = APRON.y0; y < APRON.y1; y += 6) {
    context.fillStyle = gray(random() < 0.5 ? 60 : 200, between(0.02, 0.1));
    context.fillRect(APRON.x0, y, WIDTH_M, 6);
    context.fillStyle = gray(20, 0.22);
    context.fillRect(APRON.x0, y - 0.05, WIDTH_M, 0.1);
    for (let x = APRON.x0 + between(5, 50); x < APRON.x1; x += between(35, 70)) {
      context.fillRect(x, y, 0.09, 6);
    }
  }
  // Broad weathering.
  for (let i = 0; i < 90; i++) {
    const [x, y, r] = [between(APRON.x0, APRON.x1), between(APRON.y0, APRON.y1), between(4, 16)];
    const blot = context.createRadialGradient(x, y, 0, x, y, r);
    const value = random() < 0.55 ? 40 : 210;
    blot.addColorStop(0, gray(value, 0.09));
    blot.addColorStop(1, gray(value, 0));
    context.fillStyle = blot;
    context.fillRect(x - r, y - r, 2 * r, 2 * r);
  }
  // Repaired rectangles.
  for (const [x, y, w, h] of [[17, -21, 7, 3.2], [88, 34, 4, 9], [-27, 30, 5, 3], [58, 6, 6, 3], [8, 48, 9, 2.6]]) {
    context.fillStyle = gray(30, 0.22);
    context.fillRect(x!, y!, w!, h!);
    context.strokeStyle = gray(10, 0.35);
    context.lineWidth = 0.12;
    context.strokeRect(x!, y!, w!, h!);
  }
  // Sealed cracks wander across the lanes.
  context.lineJoin = context.lineCap = "round";
  for (let i = 0; i < 16; i++) {
    let [x, y] = [between(APRON.x0, APRON.x1), between(APRON.y0, APRON.y1)];
    let heading = between(0, 2 * Math.PI);
    context.beginPath();
    context.moveTo(x, y);
    for (let j = 0; j < 14; j++) {
      heading += between(-0.55, 0.55);
      context.lineTo((x += Math.cos(heading) * 0.8), (y += Math.sin(heading) * 0.8));
    }
    context.strokeStyle = gray(8, 0.3);
    context.lineWidth = 0.1;
    context.stroke();
  }
  // Tyre marks: pairs of soft tracks 1.6 m apart, a few passes each.
  const tyres = (path: (offset: number) => void, strength: number) => {
    for (const offset of [-0.8, 0.8]) {
      for (const [w, a] of [[0.34, 0.35], [0.2, 0.65]]) {
        context.beginPath();
        path(offset);
        context.strokeStyle = gray(6, strength * a!);
        context.lineWidth = w!;
        context.stroke();
      }
    }
  };
  const arc = (x: number, y: number, r: number, a0: number, a1: number) => (offset: number) =>
    context.arc(x, y, r + offset, a0, a1);
  // An old skid circle, partly under the action, and sweeping turns.
  tyres(arc(84, -18, 13, 0.2, 6.1), 0.3);
  tyres(arc(84.5, -17.6, 13.4, 1.1, 5.2), 0.26);
  tyres(arc(83.4, -18.3, 12.7, 2.4, 6.4), 0.2);
  tyres(arc(6, 34, 22, -1.5, 0.35), 0.24);
  tyres(arc(7, 33, 23, -1.3, 0.1), 0.18);
  tyres(arc(62, 58, 30, 3.5, 5.1), 0.22);
  tyres(arc(-16, -26, 18, 0.1, 1.7), 0.24);
  tyres(arc(40, -60, 44, 1.0, 2.2), 0.16);
  for (const [x0, y0, x1, y1, s] of [[-40, -14, 12, -17.5, 0.22], [30, 44, 74, 50, 0.2], [92, 44, 104, 62, 0.3], [47, 5, 61, 12, 0.24]]) {
    const angle = Math.atan2(y1! - y0!, x1! - x0!);
    tyres((offset) => {
      const [dx, dy] = [-Math.sin(angle) * offset, Math.cos(angle) * offset];
      context.moveTo(x0! + dx, y0! + dy);
      context.lineTo(x1! + dx, y1! + dy);
    }, s!);
  }

  // Prop shadows, all in one layer so overlaps do not darken twice.
  const [shade, shadeContext] = canvas2d(width, height);
  shadeContext.setTransform(context.getTransform());
  const vertex = new Vector3();
  const cast = (geometry: BufferGeometry, matrix: Matrix4, piece = Infinity) => {
    const position = geometry.getAttribute("position");
    const step = Math.min(piece, position.count);
    for (let start = 0; start < position.count; start += step) {
      const points: [number, number][] = [];
      for (let i = start; i < Math.min(start + step, position.count); i++) {
        vertex.fromBufferAttribute(position, i).applyMatrix4(matrix);
        points.push([vertex.x + vertex.y * SHADOW_SHIFT[0], -vertex.z + vertex.y * SHADOW_SHIFT[1]]);
      }
      shadeContext.beginPath();
      for (const [x, y] of hull(points)) shadeContext.lineTo(x, y);
      shadeContext.fill();
    }
  };
  const cone = coneGeometry();
  const barrier = barrierGeometry();
  const mast = mastGeometry();
  for (const place of CONES) cast(cone, placementMatrix(place));
  for (const place of BARRIERS) cast(barrier, placementMatrix(place));
  // The mast is not convex, so project it triangle by triangle.
  cast(mast, placementMatrix({ ...MAST, yaw: 0 }), 3);
  for (const geometry of [cone, barrier, mast]) geometry.dispose();
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.globalAlpha = 0.6;
  context.drawImage(shade, 0, 0);

  const texture = new CanvasTexture(canvas);
  texture.colorSpace = NoColorSpace;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.anisotropy = 1;
  return texture;
}

/**
 * One large plane: tarmac apron with its painted survey grid, a worn edge and
 * the grass beyond. The grid is computed per pixel in world meters, so lines
 * stay crisp up close and fade instead of flickering far away.
 */
export function createGround(): { object: Mesh; dispose(): void } {
  const detail = detailTexture();
  const apron = apronTexture();
  const geometry = new PlaneGeometry(GROUND_M, GROUND_M, 4, 4);
  const material = new MeshLambertMaterial();
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uDetail = { value: detail };
    shader.uniforms.uApron = { value: apron };
    shader.uniforms.uCenter = { value: new Vector2((APRON.x0 + APRON.x1) / 2, (APRON.y0 + APRON.y1) / 2) };
    shader.uniforms.uHalf = { value: new Vector2(WIDTH_M / 2, HEIGHT_M / 2) };
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec2 vWorld;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvWorld = position.xy;");
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
        varying vec2 vWorld;
        uniform sampler2D uDetail;
        uniform sampler2D uApron;
        uniform vec2 uCenter;
        uniform vec2 uHalf;

        // Paint cover of a line at distance d (m). A line thinner than a
        // pixel keeps one pixel of width and loses strength instead.
        vec2 stripe(vec2 d, float width, vec2 pixel) {
          vec2 drawn = max(vec2(width), pixel);
          vec2 cover = clamp((0.5 * drawn - d) / pixel + 0.5, 0.0, 1.0);
          return cover * sqrt(width / drawn);
        }
        float grid(vec2 p, float period, float width, vec2 pixel) {
          vec2 d = abs(fract(p / period - 0.5) - 0.5) * period;
          vec2 cover = stripe(d, width, pixel);
          cover *= 1.0 - smoothstep(0.12, 0.4, pixel / period);
          return max(cover.x, cover.y);
        }`,
      )
      .replace(
        "#include <map_fragment>",
        `
        vec3 fine = texture2D(uDetail, vWorld / 3.7).rgb;
        vec3 broad = texture2D(uDetail, vWorld.yx / 47.0).rgb;
        vec2 pixel = max(fwidth(vWorld), vec2(1e-4));

        // Signed distance to the rounded apron edge, negative on the tarmac.
        vec2 corner = abs(vWorld - uCenter) - uHalf + ${APRON.cornerM.toFixed(1)};
        float edge = length(max(corner, 0.0)) + min(max(corner.x, corner.y), 0.0) - ${APRON.cornerM.toFixed(1)};
        float edgePixel = max(fwidth(edge), 1e-4);

        float tone = 2.0 * texture2D(uApron, (vWorld - uCenter) / (2.0 * uHalf) + 0.5).r;
        vec3 tarmac = vec3(0.0385, 0.0405, 0.0455) * (0.32 + 1.5 * fine.r) * tone;

        vec3 turf = mix(vec3(0.115, 0.165, 0.07), vec3(0.27, 0.30, 0.145), 0.5 * fine.g + 0.5 * broad.g);
        // Mown bands that follow the apron, 8 m wide.
        float mow = clamp(sin(edge * 0.3927) * 4.0, -1.0, 1.0);
        turf *= 1.0 + 0.09 * mow * smoothstep(1.2, 0.3, edgePixel);
        vec3 gravel = vec3(0.25, 0.23, 0.18) * (0.6 + 0.8 * fine.r);
        float ragged = edge + 1.1 * (fine.g - 0.5) + 1.3 * (broad.g - 0.5);

        // Grid every 5 m, stronger every 10 m, and the two world axes.
        float paint = 0.1 * grid(vWorld, 5.0, 0.05, pixel);
        paint = max(paint, 0.27 * grid(vWorld, 10.0, 0.08, pixel));
        vec2 axes = stripe(abs(vWorld), 0.11, pixel);
        paint = max(paint, 0.42 * max(axes.x, axes.y));
        paint = max(paint, 0.62 * stripe(vec2(abs(edge + 1.6)), 0.18, vec2(edgePixel)).x);
        paint *= step(edge, -1.4) * mix(1.0, 0.45, smoothstep(0.5, 0.78, fine.b));

        vec3 surface = mix(tarmac, vec3(0.78, 0.78, 0.75) * min(tone, 1.0), paint);
        surface = mix(surface, gravel, smoothstep(-0.5 * edgePixel, 0.5 * edgePixel, edge));
        surface = mix(surface, turf, smoothstep(0.5, 1.3 + edgePixel, ragged));
        diffuseColor.rgb = surface;`,
      );
  };
  const object = new Mesh(geometry, material);
  object.name = "ground";
  object.rotation.x = -Math.PI / 2;
  object.receiveShadow = true;
  object.renderOrder = -90;
  return {
    object,
    dispose() {
      geometry.dispose();
      material.dispose();
      detail.dispose();
      apron.dispose();
    },
  };
}
