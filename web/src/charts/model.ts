/**
 * Turns one finished run into the lines and marks each chart draws. Page side
 * only: truth, the true bias and fault labels are compared with the finished
 * replay here and never reach the estimator.
 */
import type { GpsDecisions, MethodId, MethodRun, PathId, RunResult, Truth } from "../core/contract.ts";
import { GPS_STATUS, GRID_STEP_US } from "../core/contract.ts";
import { CHI2_95_2D } from "../core/ellipse.ts";
import { nearestDecisionIndex } from "../metrics/metrics.ts";
import { IDENTITY } from "../ui/identity.ts";
import { linearScale, logScale } from "./scale.ts";
import type { YScale } from "./scale.ts";

export type ChartId = "error" | "uncertainty" | "nis" | "heading" | "bias";

/** One value per evaluation grid sample. */
export interface Line {
  path: PathId;
  /** "claim" is the filter's own 95% range, drawn as a tinted region. */
  role: "value" | "claim";
  name: string;
  short: string;
  /** Text beside the end of the line. */
  end: string;
  values: ArrayLike<number>;
}

/** One mark per GPS fix that reached the filter. */
export interface Dots {
  path: "ekf" | "gated";
  name: string;
  short: string;
  gps: GpsDecisions;
}

export interface Panel {
  /** Whose panel this is, when the chart is split by filter. */
  path: PathId | null;
  lines: Line[];
  dots: Dots[];
  /** 1 where the true position lies outside the filter's own 95% ellipse. */
  outside: Uint8Array | null;
}

export interface ChartText {
  title: string;
  /** What the marks mean, for screen readers. */
  about: string;
  unit: string;
  digits: number;
  /** Shown when none of the asked-for methods has this quantity. */
  absent: string;
}

export const CHART_TEXT: Record<ChartId, ChartText> = {
  error: {
    title: "Position error (m)",
    about: "Distance from each estimate to the true position, in meters.",
    unit: "m",
    digits: 2,
    absent: "",
  },
  uncertainty: {
    title: "Position error vs claimed 95% (m, log)",
    about:
      "The claimed range is the longer half-width of the filter's own 95% position ellipse. " +
      "The red strip marks times when the true position is outside that ellipse, in any direction.",
    unit: "m",
    digits: 2,
    absent: "Dead reckoning keeps no estimate of its own uncertainty.",
  },
  nis: {
    title: "GPS surprise per fix (NIS, log scale)",
    about:
      "NIS, the normalized innovation squared, is the squared distance between a GPS fix and the filter's " +
      "prediction, divided by the spread the filter expects. It has no units. The gate rejects a fix above the line.",
    unit: "",
    digits: 2,
    absent: "Dead reckoning never uses GPS.",
  },
  heading: {
    title: "Heading error (degrees)",
    about: "Estimated heading minus true heading, in degrees. Positive is counterclockwise.",
    unit: "\u00b0",
    digits: 1,
    absent: "",
  },
  bias: {
    title: "Gyro bias, estimated and true (rad/s)",
    about: "The filter's estimate of the constant gyro error, beside the value the simulator used.",
    unit: "rad/s",
    digits: 4,
    absent: "Dead reckoning does not estimate the gyro bias.",
  },
};

/** Lowest value on the log axes, in meters and in NIS. */
export const LOG_FLOOR = 0.01;
/** An angle that jumps further than this between samples has wrapped. */
export const HEADING_BREAK_DEG = 180;

/** Methods that have the quantity this chart plots. */
export function methodsFor(chart: ChartId, methods: readonly MethodId[]): MethodId[] {
  return chart === "error" || chart === "heading" ? [...methods] : methods.filter((m) => m !== "dr");
}

/**
 * Whether the true position lies outside the filter's own 95% ellipse:
 * e' P^-1 e > 5.991, multiplied through by det(P) so nothing is inverted.
 * Comparing the error with the longer semi-axis alone would miss errors across
 * a long, thin ellipse, which is what a bad gyro bias produces.
 */
export function outsideClaim(truth: Truth, run: MethodRun): Uint8Array | null {
  const { cov } = run;
  if (!cov) return null;
  return Uint8Array.from(truth.tUs, (_, i) => {
    const dx = run.px[i]! - truth.px[i]!;
    const dy = run.py[i]! - truth.py[i]!;
    const a = cov[i * 36]!;
    const b = cov[i * 36 + 1]!;
    const d = cov[i * 36 + 7]!;
    return d * dx * dx - 2 * b * dx * dy + a * dy * dy > CHI2_95_2D * (a * d - b * b) ? 1 : 0;
  });
}

export function buildPanels(
  chart: ChartId,
  result: RunResult,
  methods: readonly MethodId[],
  visible: Record<PathId, boolean>,
): Panel[] {
  const shown = methodsFor(chart, methods).filter((m) => visible[m]);
  const line = (path: PathId, values: ArrayLike<number>): Line => {
    const { name, short } = IDENTITY[path];
    return { path, role: "value", name, short, end: short, values };
  };
  const single = (lines: Line[], dots: Dots[] = []): Panel[] => [{ path: null, lines, dots, outside: null }];
  if (shown.length === 0) return [];

  switch (chart) {
    case "error":
      return single(shown.map((m) => line(m, result.methods[m].series.positionErrorM)));
    case "heading":
      return single(
        shown.map((m) =>
          line(m, result.methods[m].series.headingErrorRad.map((v) => (v * 180) / Math.PI)),
        ),
      );
    case "bias": {
      const lines = shown.map((m) => line(m, result.methods[m].run.bias));
      if (visible.truth) {
        const { truth, spec } = result.recording;
        const { name } = IDENTITY.truth;
        const values = new Float64Array(truth.tUs.length).fill(spec.gyroBiasRadps);
        lines.unshift({ path: "truth", role: "value", name, short: "True", end: "True", values });
      }
      return single(lines);
    }
    case "nis":
      return single(
        [],
        shown.map((m) => {
          const path = m as "ekf" | "gated";
          return { path, name: IDENTITY[path].name, short: IDENTITY[path].short, gps: result.methods[m].run.gps };
        }),
      );
    case "uncertainty":
      return shown.map((m): Panel => {
        const { series, run } = result.methods[m];
        const label = { path: m, name: "Error", short: "Error", end: "Error" };
        const claim = { path: m, name: "Claimed 95%", short: "Claimed", end: "Claim" };
        return {
          path: m,
          lines: [
            { ...claim, role: "claim", values: series.majorAxisM ?? [] },
            { ...label, role: "value", values: series.positionErrorM },
          ],
          dots: [],
          outside: outsideClaim(result.recording.truth, run),
        };
      });
  }
}

function lineRange(panels: readonly Panel[], skip?: PathId): [number, number] {
  let min = Infinity;
  let max = -Infinity;
  for (const panel of panels) {
    for (const { path, values } of panel.lines) {
      if (path === skip) continue;
      for (let i = 0; i < values.length; i++) {
        if (values[i]! < min) min = values[i]!;
        if (values[i]! > max) max = values[i]!;
      }
    }
  }
  return min <= max ? [min, max] : [0, 1];
}

/** True when dead reckoning is so far off that it flattens the EKF lines. */
export function flattensEkf(panels: readonly Panel[]): boolean {
  const lines = panels.flatMap((p) => p.lines);
  if (!lines.some((l) => l.path === "dr") || !lines.some((l) => l.path === "ekf" || l.path === "gated")) return false;
  const size = ([min, max]: [number, number]) => Math.max(0, max) - Math.min(0, min);
  return size(lineRange(panels)) > 2 * size(lineRange(panels, "dr"));
}

/** One scale for every panel, from the whole run, so it holds still in playback. */
export function scaleFor(chart: ChartId, panels: readonly Panel[], count: number, fitEkf: boolean): YScale {
  if (chart === "nis") {
    let max = 1;
    for (const { gps } of panels.flatMap((p) => p.dots)) {
      for (let i = 0; i < gps.count; i++) {
        max = Math.max(max, gps.nis[i]!, gps.threshold[i]!);
      }
    }
    return logScale(LOG_FLOOR, max, count);
  }
  const [min, max] = lineRange(panels, fitEkf ? "dr" : undefined);
  return chart === "uncertainty" ? logScale(LOG_FLOOR, max, count) : linearScale(min, max, count);
}

/** The gate threshold the C++ filter reported, or null with no fixes. */
export function gateThreshold(panel: Panel): number | null {
  for (const { gps } of panel.dots) {
    if (gps.count > 0 && Number.isFinite(gps.threshold[0]!)) return gps.threshold[0]!;
  }
  return null;
}

/** Grid sample at or just before a time in seconds. */
export function sampleIndex(timeS: number, count: number): number {
  return Math.min(count - 1, Math.max(0, Math.floor((timeS * 1e6) / GRID_STEP_US + 1e-6)));
}

/** The GPS decision made within the last 0.2 s, or -1 if no fix arrived. */
export function currentDecision(gps: GpsDecisions, timeS: number): number {
  const index = nearestDecisionIndex(gps, timeS);
  return index >= 0 && timeS * 1e6 - gps.tUs[index]! < 200_000 - 1 ? index : -1;
}

export function decisionWord(gps: GpsDecisions, index: number): string {
  return gps.status[index] === GPS_STATUS.REJECTED ? "rejected" : "accepted";
}

/** Fixed digits, except that very large and very small NIS stay readable. */
export function formatValue(chart: ChartId, value: number): string {
  if (!Number.isFinite(value)) return "n/a";
  const { digits } = CHART_TEXT[chart];
  const text = chart === "nis" && value > 0 && value < 0.01 ? value.toPrecision(2) : value.toFixed(digits);
  return text.replace("-", "\u2212");
}

export function withUnit(chart: ChartId, value: number): string {
  const { unit } = CHART_TEXT[chart];
  return `${formatValue(chart, value)}${unit && unit !== "\u00b0" ? " " : ""}${unit}`;
}
