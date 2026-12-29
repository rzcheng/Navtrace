import { CanvasTexture, LinearFilter, LinearMipmapLinearFilter, Sprite, SpriteMaterial, SRGBColorSpace, Vector3 } from "three";
import type { Camera } from "three";
import type { GpsState } from "./robot-gps.ts";

const FONT = '"Overpass Variable", "Overpass", "Helvetica Neue", Arial, sans-serif';
const FONT_PX = 13;
const HEIGHT = 22;
const PAD = 7;
const ICON = 12;
const INK = "#17181a";
const TARMAC = "#26282b";

export interface LabelSection {
  text: string;
  fill: string;
  ink: string;
  icon?: GpsState;
}

interface ScreenBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  /** How solidly the label is drawn, so faded ones push less. */
  weight: number;
}

/** Labels already placed this frame, most important first. */
export type Placed = ScreenBox[];

/** Each GPS state has its own shape as well as its own words and color. */
function drawIcon(g: CanvasRenderingContext2D, icon: GpsState, x: number, y: number): void {
  const r = ICON / 2 - 1;
  g.lineWidth = 2;
  g.beginPath();
  if (icon === "rejected") {
    g.strokeStyle = "#ff7a70";
    g.moveTo(x - r + 1, y - r + 1);
    g.lineTo(x + r - 1, y + r - 1);
    g.moveTo(x + r - 1, y - r + 1);
    g.lineTo(x - r + 1, y + r - 1);
  } else if (icon === "accepted") {
    g.strokeStyle = "#4fd18b";
    g.moveTo(x - r, y);
    g.lineTo(x - 1.5, y + r - 1.5);
    g.lineTo(x + r, y - r + 1);
  } else {
    g.strokeStyle = "#ffffff";
    if (icon === "missing") g.setLineDash([4.2, 3.65]);
    g.arc(x, y, r, 0, Math.PI * 2);
  }
  g.stroke();
  g.setLineDash([]);
}

/** A small sign that keeps its size on screen and always faces the viewer. */
export class Label {
  readonly sprite: Sprite;
  private readonly canvas = document.createElement("canvas");
  private readonly texture = new CanvasTexture(this.canvas);
  private width = 1;
  private sections: readonly LabelSection[] = [];
  private readonly view = new Vector3();

  constructor(order: number) {
    this.texture.colorSpace = SRGBColorSpace;
    this.texture.minFilter = LinearMipmapLinearFilter;
    this.texture.magFilter = LinearFilter;
    this.sprite = new Sprite(
      new SpriteMaterial({ map: this.texture, transparent: true, depthTest: false, depthWrite: false, toneMapped: false }),
    );
    this.sprite.renderOrder = order;
  }

  /** Draws the sign. Called again once the web font has loaded. */
  draw(sections: readonly LabelSection[] = this.sections): void {
    this.sections = sections;
    const g = this.canvas.getContext("2d")!;
    const font = `700 ${FONT_PX}px ${FONT}`;
    g.font = font;
    const widths = sections.map((s) => Math.ceil(g.measureText(s.text).width) + 2 * PAD + (s.icon ? ICON + 5 : 0));
    const width = widths.reduce((a, b) => a + b, 0);
    // Twice the display density keeps text sharp when the sign lands between pixels.
    const density = Math.min(4, 2 * Math.max(1, window.devicePixelRatio || 1));
    const [w, h] = [Math.ceil(width * density), Math.ceil(HEIGHT * density)];
    if (w !== this.canvas.width || h !== this.canvas.height) {
      this.canvas.width = w;
      this.canvas.height = h;
      // The GPU copy has a fixed size, so let it be created again.
      this.texture.dispose();
    }
    this.width = width;

    g.setTransform(density, 0, 0, density, 0, 0);
    g.clearRect(0, 0, width, HEIGHT);
    g.save();
    g.beginPath();
    g.roundRect(0, 0, width, HEIGHT, 3);
    g.clip();
    g.font = font;
    g.textBaseline = "alphabetic";
    let x = 0;
    sections.forEach((section, i) => {
      g.fillStyle = section.fill;
      g.fillRect(x, 0, widths[i]!, HEIGHT);
      let textX = x + PAD;
      if (section.icon) {
        drawIcon(g, section.icon, textX + ICON / 2, HEIGHT / 2);
        textX += ICON + 5;
      }
      g.fillStyle = section.ink;
      g.fillText(section.text, textX, HEIGHT / 2 + FONT_PX * 0.36);
      x += widths[i]!;
    });
    g.restore();
    this.texture.needsUpdate = true;
  }

  /**
   * Pins the sign offsetPx above (positive) or below (negative) a scene point
   * and fades it where it would cover a more important one.
   */
  place(point: Vector3, offsetPx: number, camera: Camera, paneWidth: number, paneHeight: number, placed: Placed): void {
    const p = camera.projectionMatrix.elements;
    const depth = -this.view.copy(point).applyMatrix4(camera.matrixWorldInverse).z;
    this.sprite.visible = depth > 0 && paneHeight > 0;
    if (!this.sprite.visible) return;

    // Meters covered by one CSS pixel at this depth; constant if orthographic.
    const metersPerPx = (2 * (p[11] === 0 ? 1 : depth)) / (paneHeight * p[5]!);
    this.sprite.position.copy(point);
    this.sprite.scale.set(this.width * metersPerPx, HEIGHT * metersPerPx, 1);
    this.sprite.center.set(0.5, offsetPx >= 0 ? -offsetPx / HEIGHT : 1 - offsetPx / HEIGHT);

    this.view.applyMatrix4(camera.projectionMatrix);
    const x = ((this.view.x + 1) / 2) * paneWidth;
    const y = ((1 - this.view.y) / 2) * paneHeight - offsetPx;
    const box: ScreenBox = {
      left: x - this.width / 2,
      right: x + this.width / 2,
      top: offsetPx >= 0 ? y - HEIGHT : y,
      bottom: offsetPx >= 0 ? y : y + HEIGHT,
      weight: 1,
    };
    let covered = 0;
    for (const other of placed) {
      const w = Math.min(box.right, other.right) - Math.max(box.left, other.left);
      const h = Math.min(box.bottom, other.bottom) - Math.max(box.top, other.top);
      if (w > 0 && h > 0) covered += (other.weight * w * h) / (this.width * HEIGHT);
    }
    box.weight = Math.max(0, 1 - covered / 0.3);
    this.sprite.material.opacity = box.weight;
    this.sprite.visible = box.weight > 0.02;
    placed.push(box);
  }

  dispose(): void {
    this.texture.dispose();
    this.sprite.material.dispose();
  }
}

export const methodSection = (text: string, fill: string): LabelSection => ({ text, fill, ink: INK });

const GPS_WORDS: Record<GpsState, string> = {
  accepted: "GPS",
  received: "GPS",
  missing: "No GPS",
  rejected: "GPS rejected",
};

export const robotSections = (truthName: string, gps: GpsState): LabelSection[] => [
  { text: truthName, fill: "#ffffff", ink: INK },
  { text: GPS_WORDS[gps], fill: TARMAC, ink: "#ffffff", icon: gps },
];

export { FONT };
