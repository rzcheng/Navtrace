/** Canvas painting for one chart panel. Text is HTML, laid out in charts.ts. */
import { GPS_STATUS } from "../core/contract.ts";
import { IDENTITY } from "../ui/identity.ts";
import type { Fault } from "../ui/timeline-model.ts";
import type { ChartId, Line, Panel } from "./model.ts";
import { HEADING_BREAK_DEG, gateThreshold } from "./model.ts";
import type { YScale } from "./scale.ts";
import { GAP, decimate, runsWhere } from "./scale.ts";

/** Plot rectangle inside the panel, in CSS pixels. */
export interface Frame {
  width: number;
  height: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface Colors {
  band: string;
  grid: string;
  gridStrong: string;
  ink2: string;
  bad: string;
}

export interface Picture {
  chart: ChartId;
  frame: Frame;
  scale: YScale;
  panel: Panel;
  faults: readonly Fault[];
  durationS: number;
  colors: Colors;
}

/** How strongly the part of the run after the playhead is drawn. */
const FUTURE_ALPHA = 0.3;
const STRIP_PX = 4;

export const xAt = (frame: Frame, durationS: number, timeS: number) =>
  frame.left + (timeS / durationS) * (frame.right - frame.left);

export const yAt = (frame: Frame, scale: YScale, value: number) =>
  frame.bottom - scale.unit(value) * (frame.bottom - frame.top);

/** Sizes a canvas to whole device pixels and returns it cleared. */
export function prepare(canvas: HTMLCanvasElement, width: number, height: number): CanvasRenderingContext2D | null {
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  const ctx = canvas.getContext("2d");
  ctx?.setTransform(ratio, 0, 0, ratio, 0, 0);
  return ctx;
}

/** Bands, gridlines and the gate line, then the whole run drawn faint. */
export function drawBase(ctx: CanvasRenderingContext2D, picture: Picture, showFuture: boolean): void {
  const { frame, scale, colors, panel, durationS } = picture;
  drawBands(ctx, picture);
  ctx.lineWidth = 1;
  for (const { value } of scale.ticks) {
    const y = Math.round(yAt(frame, scale, value)) + 0.5;
    ctx.strokeStyle = value === 0 ? colors.gridStrong : colors.grid;
    segment(ctx, frame.left, y, frame.right, y);
  }
  // Short ticks under the axis; the numbers sit below the last panel.
  ctx.strokeStyle = colors.gridStrong;
  segment(ctx, frame.left, frame.bottom + 0.5, frame.right, frame.bottom + 0.5);
  for (let t = 0; t <= durationS; t += 10) {
    const x = Math.round(xAt(frame, durationS, t)) + 0.5;
    segment(ctx, x, frame.bottom, x, frame.bottom + 4);
  }
  const gate = gateThreshold(panel);
  if (gate !== null) {
    ctx.strokeStyle = colors.ink2;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    const y = yAt(frame, scale, gate);
    segment(ctx, frame.left, y, frame.right, y);
    ctx.setLineDash([]);
  }
  if (showFuture) {
    ctx.globalAlpha = FUTURE_ALPHA;
    drawData(ctx, picture);
    ctx.globalAlpha = 1;
  }
}

/** Every line and mark. The caller sets the strength and clips by time. */
export function drawData(ctx: CanvasRenderingContext2D, picture: Picture): void {
  const { frame, panel } = picture;
  ctx.save();
  ctx.beginPath();
  // Two pixels of slack above and below, so an edge value keeps its full stroke.
  ctx.rect(frame.left, frame.top - 2, frame.right - frame.left, frame.bottom - frame.top + 4);
  ctx.clip();
  for (const line of panel.lines) {
    if (line.role === "claim") drawClaim(ctx, picture, line);
    else drawLine(ctx, picture, line);
  }
  if (panel.outside) drawOutside(ctx, picture, panel.outside);
  ctx.restore();
  drawDots(ctx, picture);
}

function segment(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number): void {
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.stroke();
}

function drawBands(ctx: CanvasRenderingContext2D, { frame, faults, durationS, colors }: Picture): void {
  const height = frame.bottom - frame.top;
  // Outages last: a fix that never arrives cannot be moved, so an outage hides an offset.
  const inOrder = [...faults].sort((a, b) => Number(a.kind === "outage") - Number(b.kind === "outage"));
  for (const fault of inOrder) {
    const x0 = xAt(frame, durationS, fault.startUs / 1e6);
    // A single-fix spike lasts 0.2 s, so give it a visible sliver.
    const width = Math.max(2, xAt(frame, durationS, fault.endUs / 1e6) - x0);
    ctx.fillStyle = colors.band;
    ctx.fillRect(x0, frame.top, width, height);
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, frame.top, width, height);
    ctx.clip();
    ctx.strokeStyle = colors.grid;
    ctx.lineWidth = 1;
    if (fault.kind === "outage") {
      // Hatched like the outage blocks on the timeline.
      for (let x = x0 - height; x < x0 + width; x += 8) segment(ctx, x, frame.bottom, x + height, frame.top);
    }
    ctx.restore();
    ctx.strokeStyle = colors.gridStrong;
    segment(ctx, x0, frame.top, x0, frame.bottom);
    if (width > 3) segment(ctx, x0 + width, frame.top, x0 + width, frame.bottom);
  }
}

/** Adds one decimated line to the current path. */
function trace(ctx: CanvasRenderingContext2D, picture: Picture, line: Line): void {
  const { frame, scale, chart } = picture;
  const { values } = line;
  const plot = frame.right - frame.left;
  const columns = plot * (window.devicePixelRatio || 1);
  const perSample = plot / Math.max(1, values.length - 1);
  // Far outside the plot is clipped anyway; keep the coordinates small.
  const y = (value: number) => Math.min(1e4, Math.max(-1e4, yAt(frame, scale, value)));
  let pen = false;
  ctx.beginPath();
  for (const i of decimate(values, columns, chart === "heading" ? HEADING_BREAK_DEG : Infinity)) {
    if (i === GAP) pen = false;
    else if (pen) ctx.lineTo(frame.left + i * perSample, y(values[i]!));
    else {
      ctx.moveTo(frame.left + i * perSample, y(values[i]!));
      pen = true;
    }
  }
}

function drawLine(ctx: CanvasRenderingContext2D, picture: Picture, line: Line): void {
  const { onPaper, dash } = IDENTITY[line.path];
  ctx.strokeStyle = onPaper;
  ctx.lineWidth = line.path === "truth" ? 1.5 : 2;
  ctx.lineJoin = "round";
  ctx.setLineDash(dash ? dash.split(" ").map(Number) : []);
  trace(ctx, picture, line);
  ctx.stroke();
  ctx.setLineDash([]);
  drawClipped(ctx, picture, line);
}

/** Small arrowheads along the top edge wherever a line runs off the scale. */
function drawClipped(ctx: CanvasRenderingContext2D, { frame, scale }: Picture, { values, path }: Line): void {
  const perSample = (frame.right - frame.left) / Math.max(1, values.length - 1);
  ctx.fillStyle = IDENTITY[path].onPaper;
  const marks = (side: 1 | -1, edge: number, test: (value: number) => boolean) => {
    for (const [from, to] of runsWhere(values.length, (i) => test(values[i]!))) {
      const start = frame.left + from * perSample;
      const end = frame.left + to * perSample;
      for (let x = Math.min(start + 5, frame.right - 5); x <= Math.max(start + 5, end - 4); x += 22) {
        ctx.beginPath();
        ctx.moveTo(x - 4.5, edge + side * 7);
        ctx.lineTo(x + 4.5, edge + side * 7);
        ctx.lineTo(x, edge);
        ctx.fill();
      }
    }
  };
  marks(1, frame.top, (value) => value > scale.hi);
  // On a log axis the bottom edge means "at most", so only linear axes clip.
  if (scale.lo <= 0) marks(-1, frame.bottom, (value) => value < scale.lo);
}

/** The filter's claimed range: tinted from the bottom edge up to its limit. */
function drawClaim(ctx: CanvasRenderingContext2D, picture: Picture, line: Line): void {
  const { frame } = picture;
  const { onPaper } = IDENTITY[line.path];
  const strength = ctx.globalAlpha;
  trace(ctx, picture, line);
  ctx.strokeStyle = onPaper;
  ctx.lineWidth = 1.25;
  ctx.stroke();
  ctx.lineTo(frame.right, frame.bottom);
  ctx.lineTo(frame.left, frame.bottom);
  ctx.globalAlpha = strength * 0.13;
  ctx.fillStyle = onPaper;
  ctx.fill();
  ctx.globalAlpha = strength;
}

/** Strip on the bottom edge while the truth is outside the claimed ellipse. */
function drawOutside(ctx: CanvasRenderingContext2D, { frame, colors }: Picture, outside: Uint8Array): void {
  const perSample = (frame.right - frame.left) / Math.max(1, outside.length - 1);
  ctx.fillStyle = colors.bad;
  for (const [from, to] of runsWhere(outside.length, (i) => outside[i] === 1)) {
    ctx.fillRect(
      frame.left + from * perSample,
      frame.bottom - STRIP_PX,
      Math.max(1, (to - from + 1) * perSample),
      STRIP_PX,
    );
  }
}

/** Accepted fixes are dots, rejected ones crosses. Basic is solid, gated open. */
function drawDots(ctx: CanvasRenderingContext2D, picture: Picture): void {
  const { frame, scale, panel, durationS } = picture;
  const small = (frame.right - frame.left) / 301 < 1.6;
  for (const { path, gps } of panel.dots) {
    const color = IDENTITY[path].onPaper;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    for (let i = 0; i < gps.count; i++) {
      if (!Number.isFinite(gps.nis[i]!)) continue;
      const x = xAt(frame, durationS, gps.tUs[i]! / 1e6);
      const y = yAt(frame, scale, gps.nis[i]!);
      if (gps.status[i] === GPS_STATUS.REJECTED) {
        ctx.lineWidth = small ? 1.1 : 1.5;
        cross(ctx, x, y, small ? 2.5 : 3.25);
      } else {
        ctx.beginPath();
        ctx.arc(x, y, path === "ekf" ? (small ? 1.4 : 1.9) : small ? 2.2 : 2.9, 0, Math.PI * 2);
        ctx.lineWidth = small ? 1 : 1.25;
        if (path === "ekf") ctx.fill();
        else ctx.stroke();
      }
    }
  }
}

function cross(ctx: CanvasRenderingContext2D, x: number, y: number, r: number): void {
  segment(ctx, x - r, y - r, x + r, y + r);
  segment(ctx, x - r, y + r, x + r, y - r);
}
