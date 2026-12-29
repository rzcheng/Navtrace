import {
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  LinearMipmapLinearFilter,
  Mesh,
  MeshLambertMaterial,
  SRGBColorSpace,
} from "three";
import { APRON, SCALE_BAR, canvas2d, decorRandom } from "./environment-layout.ts";

const ATLAS_W = 2048;
const ATLAS_H = 1024;
const FONT = '"Overpass Variable", Overpass, "Helvetica Neue", Arial, sans-serif';

type Anchor = "left" | "center" | "right";

interface Label {
  text: string;
  /** Where the text sits: baseline height y, and x at the anchor. */
  x: number;
  y: number;
  /** Digit height in meters. */
  size: number;
  anchor: Anchor;
  strength: number;
}

/**
 * Everything stencilled on the tarmac except the grid itself: coordinate
 * numerals, the start box with its axis arrows, and a 10 m scale bar.
 * One mesh with one small atlas texture.
 */
export function createPaint(): { object: Mesh; dispose(): void } {
  const positions: number[] = [];
  const uvs: number[] = [];
  const colors: number[] = [];

  const vertex = (x: number, y: number, u: number, v: number, strength: number) => {
    positions.push(x, 0, -y);
    uvs.push(u, v);
    colors.push(1, 1, 1, strength);
  };
  /** Corners counterclockwise from lower left, texture box in [0, 1]. */
  const quad = (x0: number, y0: number, x1: number, y1: number, box: readonly number[], strength: number) => {
    const [u0, v0, u1, v1] = box as [number, number, number, number];
    vertex(x0, y0, u0, v0, strength);
    vertex(x1, y0, u1, v0, strength);
    vertex(x1, y1, u1, v1, strength);
    vertex(x0, y0, u0, v0, strength);
    vertex(x1, y1, u1, v1, strength);
    vertex(x0, y1, u0, v1, strength);
  };
  // The bottom strip of the atlas is plain worn paint. Sample it in meters.
  const WORN_PX = 128;
  const solid = (x0: number, y0: number, x1: number, y1: number, strength = 0.85) => {
    const u = 0.04 + Math.abs(Math.sin(x0 * 12.9 + y0 * 78.2)) * 0.3;
    const width = ((x1 - x0) * 100) / ATLAS_W;
    const height = Math.min(WORN_PX - 24, (y1 - y0) * 100) / ATLAS_H;
    const v = 12 / ATLAS_H;
    quad(x0, y0, x1, y1, [u, v, Math.min(0.98, u + width), v + height], strength);
  };
  const triangle = (points: readonly [number, number][], strength = 0.85) => {
    for (const [x, y] of points) vertex(x, y, 0.5 + x * 0.02, 0.05 + y * 0.01, strength);
  };

  // Start box around the origin. Its lower and left edges run on as x and y.
  const [bx, by, w] = [1.5, 1.25, 0.1];
  const reach = 4.2;
  solid(-bx - w, -by - w, reach, -by);
  solid(-bx - w, -by, -bx, reach);
  solid(-bx, by, bx + w, by + w);
  solid(bx, -by, bx + w, by);
  const [ax, ay] = [-by - w / 2, -bx - w / 2];
  triangle([[reach, ax - 0.26], [reach + 0.7, ax], [reach, ax + 0.26]]);
  triangle([[ay + 0.26, reach], [ay, reach + 0.7], [ay - 0.26, reach]]);

  const labels: Label[] = [
    { text: "x", x: reach + 0.95, y: ax - 0.2, size: 0.62, anchor: "left", strength: 0.9 },
    { text: "y", x: ay, y: reach + 1.05, size: 0.62, anchor: "center", strength: 0.9 },
    { text: "START", x: 0.3, y: -by - 0.95, size: 0.55, anchor: "left", strength: 0.9 },
  ];

  // Coordinates in meters along the two axes, on every 10 m line.
  for (let x = Math.ceil((APRON.x0 + 4) / 10) * 10; x <= APRON.x1 - 4; x += 10) {
    if (x !== 0) labels.push({ text: signed(x), x: x + 0.3, y: -1.4, size: 0.95, anchor: "left", strength: 0.72 });
  }
  for (let y = Math.ceil((APRON.y0 + 4) / 10) * 10; y <= APRON.y1 - 4; y += 10) {
    if (y !== 0) labels.push({ text: signed(y), x: -0.35, y: y + 0.35, size: 0.95, anchor: "right", strength: 0.72 });
  }

  // Scale bar: 10 m in five blocks, alternately filled and outlined.
  const { x: sx, y: sy } = SCALE_BAR;
  for (let i = 0; i < 5; i++) {
    const x0 = sx + 2 * i;
    if (i % 2 === 0) solid(x0, sy, x0 + 2, sy + 0.4, 0.8);
    else {
      solid(x0, sy, x0 + 2, sy + 0.07, 0.8);
      solid(x0, sy + 0.33, x0 + 2, sy + 0.4, 0.8);
    }
  }
  for (const [value, text] of [[0, "0"], [10, "10 m"]] as const) {
    labels.push({ text, x: sx + value, y: sy + 0.65, size: 0.7, anchor: value ? "right" : "left", strength: 0.8 });
  }

  // Lay each distinct text into the atlas on simple shelves.
  const pxPerM = 105;
  const pad = 10;
  const cells = new Map<string, { px: number; py: number; w: number; h: number; font: number; text: string }>();
  let [cursorX, cursorY, shelf] = [pad, pad, 0];
  const [canvas, context] = canvas2d(ATLAS_W, ATLAS_H);
  for (const { text, size } of labels) {
    const key = `${size}|${text}`;
    if (cells.has(key)) continue;
    // Digits are about 0.7 of the font size, so scale up to hit the height.
    const font = (size * pxPerM) / 0.7;
    // A fixed advance per character leaves room whichever font arrives.
    const cellW = Math.ceil(text.length * font * 0.72 + 2 * pad);
    const cellH = Math.ceil(font * 1.15);
    if (cursorX + cellW + pad > ATLAS_W) [cursorX, cursorY, shelf] = [pad, cursorY + shelf + pad, 0];
    cells.set(key, { px: cursorX, py: cursorY, w: cellW, h: cellH, font, text });
    cursorX += cellW + pad;
    shelf = Math.max(shelf, cellH);
  }

  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.anisotropy = 8;

  const draw = () => {
    context.globalCompositeOperation = "source-over";
    // Clear to transparent white so filtering never pulls in dark edges.
    context.clearRect(0, 0, ATLAS_W, ATLAS_H);
    context.fillStyle = "#fff";
    context.fillRect(0, ATLAS_H - WORN_PX, ATLAS_W, WORN_PX);
    context.textBaseline = "alphabetic";
    context.textAlign = "left";
    for (const cell of cells.values()) {
      context.font = `700 ${cell.font}px ${FONT}`;
      context.fillText(cell.text, cell.px + pad, cell.py + cell.font * 0.88);
    }
    // Chipped paint.
    const random = decorRandom(3);
    context.globalCompositeOperation = "destination-out";
    for (let i = 0; i < 26000; i++) {
      context.globalAlpha = 0.25 + 0.6 * random();
      const r = 0.6 + 2.2 * random() ** 3;
      context.fillRect(random() * ATLAS_W, random() * ATLAS_H, r * 1.6, r);
    }
    context.globalAlpha = 1;
    texture.needsUpdate = true;
  };

  // Text widths come from the final font, so place quads after measuring.
  const textStart = positions.length;
  const geometry = new BufferGeometry();
  const place = () => {
    positions.length = textStart;
    uvs.length = (textStart / 3) * 2;
    colors.length = (textStart / 3) * 4;
    for (const label of labels) {
      const cell = cells.get(`${label.size}|${label.text}`)!;
      context.font = `700 ${cell.font}px ${FONT}`;
      const inkM = Math.min(cell.w - 2 * pad, context.measureText(label.text).width) / pxPerM;
      const shift = label.anchor === "left" ? 0 : label.anchor === "right" ? inkM : inkM / 2;
      const x0 = label.x - shift - pad / pxPerM;
      const y1 = label.y + (cell.font * 0.88) / pxPerM;
      quad(
        x0,
        y1 - cell.h / pxPerM,
        x0 + cell.w / pxPerM,
        y1,
        [cell.px / ATLAS_W, 1 - (cell.py + cell.h) / ATLAS_H, (cell.px + cell.w) / ATLAS_W, 1 - cell.py / ATLAS_H],
        label.strength,
      );
    }
    // The vertex count never changes, so a second pass reuses the buffers.
    const write = (name: string, data: number[], size: number) => {
      const old = geometry.getAttribute(name) as BufferAttribute | undefined;
      if (old) old.copyArray(data).needsUpdate = true;
      else geometry.setAttribute(name, new BufferAttribute(new Float32Array(data), size));
    };
    write("position", positions, 3);
    write("uv", uvs, 2);
    write("color", colors, 4);
    write("normal", positions.map((_, i) => (i % 3 === 1 ? 1 : 0)), 3);
  };
  draw();
  place();

  // The page font may still be loading; repaint once it is there. No space in
  // the sample: every subset of the font has one, so all would be fetched.
  let disposed = false;
  void document.fonts.load(`700 40px ${FONT}`, "START0123456789").then(
    (faces) => {
      if (disposed || faces.length === 0) return;
      draw();
      place();
    },
    () => {},
  );

  const material = new MeshLambertMaterial({
    map: texture,
    color: 0xe4e4de,
    vertexColors: true,
    transparent: true,
    depthWrite: false,
    // Coplanar with the ground: pull it toward the camera, do not raise it.
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const object = new Mesh(geometry, material);
  object.name = "paint";
  object.receiveShadow = true;
  object.renderOrder = -80;
  object.frustumCulled = false;
  return {
    object,
    dispose() {
      disposed = true;
      geometry.dispose();
      material.dispose();
      texture.dispose();
    },
  };
}

/** Painted numerals use a true minus sign. */
function signed(value: number): string {
  return value < 0 ? `\u2212${-value}` : String(value);
}
