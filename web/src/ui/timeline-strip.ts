import { GPS_STATUS } from "../core/contract.ts";
import { FIX_COUNT, STEP_US } from "./timeline-model.ts";

/** Maps recording time to CSS pixels inside the plot area. */
export interface TimeScale {
  width: number;
  /** Space kept free at both ends so the playhead is never cut off. */
  pad: number;
  x(us: number): number;
  /** Pixels per microsecond. */
  perUs: number;
}

export function timeScale(width: number, pad: number, durationUs: number): TimeScale {
  const perUs = Math.max(1, width - 2 * pad) / durationUs;
  return { width, pad, perUs, x: (us) => pad + us * perUs };
}

function prepare(canvas: HTMLCanvasElement, width: number, height: number): CanvasRenderingContext2D | null {
  const ratio = Math.min(3, window.devicePixelRatio || 1);
  canvas.width = Math.max(1, Math.round(width * ratio));
  canvas.height = Math.max(1, Math.round(height * ratio));
  const ctx = canvas.getContext("2d");
  ctx?.setTransform(ratio, 0, 0, ratio, 0, 0);
  return ctx;
}

/** Second marks in white road paint. Numbers are DOM text on top of this. */
export function drawRuler(canvas: HTMLCanvasElement, scale: TimeScale, height: number, paint: string): void {
  const ctx = prepare(canvas, scale.width, height);
  if (!ctx) return;
  ctx.fillStyle = paint;
  for (let s = 0; s <= 60; s++) {
    const length = s % 10 === 0 ? 10 : s % 5 === 0 ? 7 : 4;
    const thick = s % 5 === 0 ? 2 : 1;
    ctx.globalAlpha = s % 5 === 0 ? 1 : 0.7;
    ctx.fillRect(Math.round(scale.x(s * 1e6)) - thick / 2, height - length, thick, length);
  }
}

/**
 * One mark per fix: a short tick when accepted, a tall cross when rejected,
 * nothing when the fix never arrived. On narrow screens fixes are closer than
 * a cross is wide, so a run of rejections keeps every other cross or fewer.
 */
export function drawDecisions(
  canvas: HTMLCanvasElement,
  scale: TimeScale,
  height: number,
  status: Uint8Array | null,
  colors: { accepted: string; rejected: string },
): void {
  const ctx = prepare(canvas, scale.width, height);
  if (!ctx || !status) return;
  const spacing = STEP_US * scale.perUs;
  const middle = height / 2;

  ctx.fillStyle = colors.accepted;
  const tick = Math.min(2, Math.max(1, spacing * 0.4));
  for (let i = 0; i < FIX_COUNT; i++) {
    if (status[i] !== GPS_STATUS.ACCEPTED) continue;
    ctx.fillRect(scale.x(i * STEP_US) - tick / 2, middle - 3.5, tick, 7);
  }

  const every = Math.max(1, Math.ceil(4 / spacing - 0.05));
  const half = Math.min(3, Math.max(2, (spacing * every) / 2));
  const reach = height / 2 - 2;
  ctx.strokeStyle = colors.rejected;
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  let run = 0;
  for (let i = 0; i < FIX_COUNT; i++) {
    if (status[i] !== GPS_STATUS.REJECTED) {
      run = 0;
      continue;
    }
    if (run++ % every !== 0) continue;
    const x = scale.x(i * STEP_US);
    ctx.moveTo(x - half, middle - reach);
    ctx.lineTo(x + half, middle + reach);
    ctx.moveTo(x + half, middle - reach);
    ctx.lineTo(x - half, middle + reach);
  }
  ctx.stroke();
}
