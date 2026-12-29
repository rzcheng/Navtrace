import { CanvasTexture, Group, LinearFilter, LinearMipmapLinearFilter, Sprite, SpriteMaterial, SRGBColorSpace, Vector3 } from "three";
import type { FrameContext } from "./layer.ts";
import type { GpsState } from "./robot-gps.ts";
import { isClear, pickSpot, slideInto, spotsAround } from "./sign-layout.ts";
import type { Board, Box } from "./sign-layout.ts";

const FONT = '"Overpass Variable", "Overpass", "Helvetica Neue", Arial, sans-serif';
const FONT_PX = 13;
export const HEIGHT = 22;
const PAD = 7;
const ICON = 12;
const INK = "#17181a";
const TARMAC = "#26282b";
/** Signs keep this far from the edge of the free area. */
const EDGE_PX = 6;
/** A sign stays while the middle of its marker is at most this far out of view. */
const BEYOND_PX = 20;
const LEADER_PX = 1.25;
/** Shorter leader lines say nothing that the sign's position does not. */
const LEADER_MIN_PX = 14;
/** While driving, a better spot has to stay free this long before a sign moves there. */
const SETTLE_S = 0.6;
/** Time constant of a sign's glide to a new spot, and of its fade. */
const GLIDE_S = 0.09;

type PaneView = Pick<FrameContext, "camera" | "width" | "height" | "insets">;
export interface LabelFrame extends PaneView {
  /** Playing time since the last frame. 0 when paused, which settles signs at once. */
  playS: number;
  /** Whether signs may glide and fade. */
  smooth: boolean;
}

export const labelFrame = (frame: FrameContext, smooth: boolean): LabelFrame => ({
  camera: frame.camera,
  width: frame.width,
  height: frame.height,
  insets: frame.insets,
  playS: frame.state.playing ? frame.dt : 0,
  smooth,
});

/** How far to move toward a goal on this frame. */
const step = ({ playS, smooth }: LabelFrame) => (playS > 0 && smooth ? 1 - Math.exp(-playS / GLIDE_S) : 1);

export interface LabelSection {
  text: string;
  fill: string;
  ink: string;
  icon?: GpsState;
}

/** The part of the pane that panels leave free, less a small edge. */
export const freeArea = ({ width, height, insets }: PaneView): Box => ({
  left: insets.left + EDGE_PX,
  right: width - insets.right - EDGE_PX,
  top: insets.top + EDGE_PX,
  bottom: height - insets.bottom - EDGE_PX,
});

const seen = new Vector3();

/** Pane position of a scene point in CSS pixels, or null behind the camera. */
export function toPane(point: Vector3, { camera, width, height }: PaneView): { x: number; y: number } | null {
  seen.copy(point).applyMatrix4(camera.matrixWorldInverse);
  if (seen.z >= -0.05) return null;
  seen.applyMatrix4(camera.projectionMatrix);
  return { x: ((seen.x + 1) / 2) * width, y: ((1 - seen.y) / 2) * height };
}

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

/**
 * A small sign that keeps its size on screen and always faces the viewer. It
 * finds a clear spot near its marker, with a leader line when that is not close.
 */
export class Label {
  readonly object = new Group();
  private readonly sprite: Sprite;
  private readonly leader = new Sprite(
    new SpriteMaterial({ transparent: true, depthTest: false, depthWrite: false, toneMapped: false }),
  );
  private readonly canvas = document.createElement("canvas");
  private readonly texture = new CanvasTexture(this.canvas);
  private width = 1;
  private sections: readonly LabelSection[] = [];
  /** Top left corner relative to the point the sign belongs to, while shown. */
  private at: { x: number; y: number } | null = null;
  private spot = -1;
  private betterS = 0;
  private strength = 0;

  constructor(order: number) {
    this.texture.colorSpace = SRGBColorSpace;
    this.texture.minFilter = LinearMipmapLinearFilter;
    this.texture.magFilter = LinearFilter;
    this.sprite = new Sprite(
      new SpriteMaterial({ map: this.texture, transparent: true, depthTest: false, depthWrite: false, toneMapped: false }),
    );
    // Both reach far from the point that three.js would test.
    this.sprite.frustumCulled = this.leader.frustumCulled = false;
    this.order = order;
    this.object.add(this.leader, this.sprite);
    this.object.visible = false;
  }

  set order(order: number) {
    this.sprite.renderOrder = order;
    this.leader.renderOrder = order - 0.5;
  }

  /** Color of the leader line. */
  set line(color: string) {
    this.leader.material.color.set(color);
  }

  /** Width of the sign in CSS pixels. */
  get widthPx(): number {
    return this.width;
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
   * Puts the sign beside its marker, clear of everything on the board, and adds
   * it there. Hides it when it fits nowhere or its marker is out of view.
   */
  place(anchor: Vector3, marker: Box | null, first: "above" | "below", frame: LabelFrame, board: Board): boolean {
    const free = freeArea(frame);
    const x = marker ? (marker.left + marker.right) / 2 : NaN;
    const y = marker ? (marker.top + marker.bottom) / 2 : NaN;
    const near =
      x > free.left - BEYOND_PX && x < free.right + BEYOND_PX && y > free.top - BEYOND_PX && y < free.bottom + BEYOND_PX;
    if (!marker || !near) {
      this.hide();
      return false;
    }
    const spots = spotsAround(marker, this.width, HEIGHT, first).map((spot) => slideInto(spot, free));
    const best = pickSpot(spots, board);
    this.betterS = best === this.spot ? 0 : this.betterS + frame.playS;
    // While driving, stay put as long as the spot is good, so signs do not hop.
    const stay = frame.playS > 0 && this.betterS < SETTLE_S && this.spot >= 0 && isClear(spots[this.spot]!, board);
    if (!stay) {
      this.spot = best;
      this.betterS = 0;
    }
    const box = spots[this.spot];
    if (!box) {
      this.fade(frame);
      return false;
    }
    board.signs.push(box);
    this.put(anchor, box, marker, frame);
    return true;
  }

  /** Draws the sign over this box, joined to its marker. */
  put(anchor: Vector3, box: Box, marker: Box | null, frame: LabelFrame): void {
    const from = toPane(anchor, frame);
    if (!from) {
      this.hide();
      return;
    }
    const target = { x: box.left - from.x, y: box.top - from.y };
    const share = step(frame);
    this.at = this.at
      ? { x: this.at.x + share * (target.x - this.at.x), y: this.at.y + share * (target.y - this.at.y) }
      : target;
    this.strength += share * (1 - this.strength);

    const { at, width } = this;
    // Meters covered by one CSS pixel at this depth; constant if orthographic.
    const p = frame.camera.projectionMatrix.elements;
    const depth = -seen.copy(anchor).applyMatrix4(frame.camera.matrixWorldInverse).z;
    const metersPerPx = (2 * (p[11] === 0 ? 1 : depth)) / (frame.height * p[5]!);
    this.sprite.position.copy(anchor);
    this.sprite.scale.set(width * metersPerPx, HEIGHT * metersPerPx, 1);
    // A sprite's center is the spot on it that sits on its position.
    this.sprite.center.set(-at.x / width, 1 + at.y / HEIGHT);
    this.dim(1);
    this.object.visible = true;

    // The line runs from the anchor to the nearest point of the sign.
    const [dx, dy] = [Math.max(at.x, Math.min(at.x + width, 0)), Math.max(at.y, Math.min(at.y + HEIGHT, 0))];
    const reach = Math.hypot(dx, dy);
    let edge = 0;
    if (marker && reach > 0) {
      const across = (dx > 0 ? marker.right - from.x : from.x - marker.left) / Math.max(1e-6, Math.abs(dx));
      const down = (dy > 0 ? marker.bottom - from.y : from.y - marker.top) / Math.max(1e-6, Math.abs(dy));
      edge = reach * Math.min(1, Math.max(0, Math.min(across, down)));
    }
    this.leader.visible = marker !== null && reach - edge > LEADER_MIN_PX;
    if (!this.leader.visible) return;
    // The corners of the marker's box are empty, so the line starts inside it.
    const start = 0.6 * edge;
    const length = reach - start;
    this.leader.position.copy(anchor);
    this.leader.material.rotation = Math.atan2(-dy, dx);
    this.leader.scale.set(length * metersPerPx, LEADER_PX * metersPerPx, 1);
    this.leader.center.set(-start / length, 0.5);
  }

  /** Fades a sign that was just placed along with the thing it names. */
  dim(opacity: number): void {
    this.sprite.material.opacity = this.leader.material.opacity = this.strength * opacity;
  }

  hide(): void {
    this.object.visible = false;
    this.at = null;
    this.spot = -1;
    this.strength = this.betterS = 0;
  }

  /** Fades out where it was. The sign never stays half visible. */
  fade(frame: LabelFrame): void {
    this.strength *= 1 - step(frame);
    if (this.strength < 0.05) this.hide();
    else this.dim(1);
  }

  dispose(): void {
    this.texture.dispose();
    this.sprite.material.dispose();
    this.leader.material.dispose();
  }
}

/** "received" has no words: with no filter to answer for it, a fix is nothing to report. */
const GPS_WORDS: Record<Exclude<GpsState, "received">, string> = {
  accepted: "GPS accepted",
  missing: "No GPS",
  rejected: "GPS rejected",
};

const VERDICT_WORDS: Record<GpsState, string> = {
  accepted: "Accepted",
  received: "GPS",
  missing: "No GPS",
  rejected: "Rejected",
};

export const robotSections = (truthName: string, gps: GpsState): LabelSection[] => [
  { text: truthName, fill: "#ffffff", ink: INK },
  ...(gps === "received" ? [] : [{ text: GPS_WORDS[gps], fill: TARMAC, ink: "#ffffff", icon: gps }]),
];

/** An estimate's sign, with what its filter did to the newest fix if that needs saying. */
export const estimateSections = (name: string, fill: string, verdict: GpsState | null): LabelSection[] => [
  { text: name, fill, ink: INK },
  ...(verdict ? [{ text: VERDICT_WORDS[verdict], fill: TARMAC, ink: "#ffffff", icon: verdict }] : []),
];

export { FONT };
