/** Axis and decimation math. No DOM here, so the tests can run it directly. */

export interface Tick {
  value: number;
  label: string;
}

export interface YScale {
  lo: number;
  hi: number;
  ticks: Tick[];
  /** Position in the plot: 0 at the bottom edge, 1 at the top, not clamped. */
  unit(value: number): number;
}

/** A 1, 2 or 5 times a power of ten that is at least `raw`. */
export function niceStep(raw: number): number {
  const power = 10 ** Math.floor(Math.log10(raw));
  const lead = raw / power;
  return (lead <= 1.0001 ? 1 : lead <= 2.0001 ? 2 : lead <= 5.0001 ? 5 : 10) * power;
}

const minus = (text: string) => text.replace("-", "\u2212");

/** Linear scale that contains min, max and zero, with about `count` steps. */
export function linearScale(min: number, max: number, count: number): YScale {
  const low = Math.min(0, min);
  // An all-zero line still needs an axis, so give it one unit of height.
  const high = min < 0 || max > 0 ? Math.max(0, max) : 1;
  const span = high - low;
  const step = niceStep(span / (Math.max(1, count) + 1));
  // A little headroom, then stop at the next fifth of a step, not the next tick.
  const edge = step / 5;
  const lo = low < 0 ? Math.floor((low - span * 0.02) / edge) * edge : 0;
  const hi = high > 0 ? Math.ceil((high + span * 0.02) / edge) * edge : 0;
  const digits = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
  const ticks: Tick[] = [];
  for (let k = Math.ceil(lo / step - 1e-9); k * step <= hi + step * 1e-9; k++) {
    ticks.push({ value: k * step, label: minus((k * step).toFixed(k === 0 ? 0 : digits)) });
  }
  return { lo, hi, ticks, unit: (value) => (value - lo) / (hi - lo) };
}

/**
 * Log10 scale from `floor` up to at least `max`, with a tick at each power of
 * ten. Anything below the floor is drawn on the bottom edge, so that tick
 * reads "at most".
 */
export function logScale(floor: number, max: number, count: number): YScale {
  const lo = floor;
  const hi = Math.max(max * 1.25, floor * 10);
  const from = Math.log10(lo);
  const span = Math.log10(hi) - from;
  const first = Math.round(from);
  const last = Math.floor(from + span + 1e-9);
  const every = Math.max(1, Math.ceil((last - first) / Math.max(1, count)));
  const ticks: Tick[] = [];
  for (let k = first; k <= last; k += every) {
    const text = k < 0 ? (10 ** k).toFixed(-k) : String(10 ** k);
    ticks.push({ value: 10 ** k, label: k === first ? `\u2264${text}` : text });
  }
  return { lo, hi, ticks, unit: (value) => (Math.log10(Math.max(value, lo)) - from) / span };
}

/** Marks a gap in a decimated line. */
export const GAP = -1;

/**
 * Picks the samples worth drawing when many share a pixel column: the first,
 * smallest, largest and last of each column. A one-sample spike always
 * survives. Returns sample indices in time order, with GAP where the line must
 * lift: at missing values and at jumps larger than `breakAt`, such as an angle
 * wrapping from 180 to -180 degrees.
 */
export function decimate(values: ArrayLike<number>, columns: number, breakAt = Infinity): number[] {
  const n = values.length;
  const out: number[] = [];
  if (n === 0) return out;
  const perSample = Math.max(1, Math.floor(columns)) / Math.max(1, n - 1);
  let first = -1;
  let last = -1;
  let low = -1;
  let high = -1;
  let column = -1;
  const flush = () => {
    if (first < 0) return;
    const middle = low < high ? [low, high] : [high, low];
    for (const i of [first, ...middle, last]) if (out[out.length - 1] !== i) out.push(i);
    first = -1;
  };
  const lift = () => {
    flush();
    if (out.length > 0 && out[out.length - 1] !== GAP) out.push(GAP);
  };
  for (let i = 0; i < n; i++) {
    const value = values[i]!;
    if (!Number.isFinite(value)) {
      lift();
      continue;
    }
    if (i > 0 && Math.abs(value - values[i - 1]!) > breakAt) lift();
    const at = Math.floor(i * perSample);
    if (at !== column) flush();
    column = at;
    if (first < 0) first = low = high = i;
    if (value < values[low]!) low = i;
    if (value > values[high]!) high = i;
    last = i;
  }
  flush();
  if (out[out.length - 1] === GAP) out.pop();
  return out;
}

/** Inclusive [from, to] index ranges in which `test` holds. */
export function runsWhere(count: number, test: (index: number) => boolean): [number, number][] {
  const runs: [number, number][] = [];
  let start = -1;
  for (let i = 0; i <= count; i++) {
    const inside = i < count && test(i);
    if (inside && start < 0) start = i;
    if (!inside && start >= 0) {
      runs.push([start, i - 1]);
      start = -1;
    }
  }
  return runs;
}

/**
 * Moves label centers apart until they are at least `gap` px from each other,
 * keeping their order and staying inside [top, bottom] when there is room.
 */
export function spreadLabels(centers: readonly number[], gap: number, top: number, bottom: number): number[] {
  const order = centers.map((_, i) => i).sort((a, b) => centers[a]! - centers[b]! || a - b);
  const placed = [...centers];
  let limit = top;
  for (const i of order) {
    placed[i] = Math.max(limit, placed[i]!);
    limit = placed[i]! + gap;
  }
  limit = bottom;
  for (const i of [...order].reverse()) {
    placed[i] = Math.min(limit, placed[i]!);
    limit = placed[i]! - gap;
  }
  return placed;
}
