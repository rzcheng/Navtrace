/**
 * Error metrics with the same definitions as tools/evaluate.py and
 * tools/fault_metrics.py. Everything here is page side: truth and fault labels
 * are compared with the finished replay and never reach the estimator.
 */
import type {
  GpsDecisions,
  MethodMetrics,
  MethodRun,
  MethodSeries,
  Recording,
  RecoveryWindow,
  SettlingStatus,
  Truth,
} from "../core/contract.ts";
import { GPS_STATUS, GRID_STEP_US } from "../core/contract.ts";
import { covarianceEllipse } from "../core/ellipse.ts";

const TWO_PI = 2 * Math.PI;

/** Estimate minus truth in radians, wrapped to [-pi, pi). */
export function wrappedAngleDifference(estimated: number, truth: number): number {
  let turn = (estimated - truth + Math.PI) % TWO_PI;
  if (turn < 0) turn += TWO_PI;
  // Adding 2 pi to a tiny negative remainder can round up to exactly 2 pi.
  if (turn >= TWO_PI) turn = 0;
  return turn - Math.PI;
}

export function computeSeries(truth: Truth, run: MethodRun): MethodSeries {
  const n = truth.tUs.length;
  if (n === 0 || run.px.length !== n || run.py.length !== n || run.yaw.length !== n) {
    throw new RangeError("the estimate and truth need the same nonempty time grid");
  }
  if (run.cov && run.cov.length !== n * 36) throw new RangeError("expected 36 covariance values per sample");
  const positionErrorM = new Float64Array(n);
  const headingErrorRad = new Float64Array(n);
  const majorAxisM = run.cov ? new Float64Array(n) : null;
  const minorAxisM = run.cov ? new Float64Array(n) : null;
  for (let i = 0; i < n; i++) {
    const dx = run.px[i]! - truth.px[i]!;
    const dy = run.py[i]! - truth.py[i]!;
    positionErrorM[i] = Math.sqrt(dx * dx + dy * dy);
    headingErrorRad[i] = wrappedAngleDifference(run.yaw[i]!, truth.yaw[i]!);
    if (!Number.isFinite(positionErrorM[i]!) || !Number.isFinite(headingErrorRad[i]!)) {
      throw new RangeError("nonfinite pose in the estimate or truth");
    }
    if (run.cov && majorAxisM && minorAxisM) {
      // Rows and columns 0 and 1 of the 6x6 covariance are px and py.
      const at = i * 36;
      const ellipse = covarianceEllipse(run.cov[at]!, run.cov[at + 1]!, run.cov[at + 7]!);
      majorAxisM[i] = ellipse.major;
      minorAxisM[i] = ellipse.minor;
    }
  }
  return { positionErrorM, headingErrorRad, majorAxisM, minorAxisM };
}

/** Root mean square of values[from..to), or null when the range is empty. */
function rms(values: Float64Array, from = 0, to = values.length): number | null {
  if (to <= from) return null;
  let sum = 0;
  for (let i = from; i < to; i++) sum += values[i]! * values[i]!;
  return Math.sqrt(sum / (to - from));
}

/**
 * Position RMSE in meters over the half-open interval [startUs, endUs), the way
 * the Python tools score an outage: the sample at endUs already includes the
 * returning fix. Null when the interval holds no grid sample. For the whole
 * recording use computeMetrics, which also counts the last sample.
 */
export function rmseOver(series: MethodSeries, startUs: number, endUs: number): number | null {
  const n = series.positionErrorM.length;
  const from = Math.max(0, Math.ceil(startUs / GRID_STEP_US));
  const to = Math.min(n, Math.ceil(endUs / GRID_STEP_US));
  return rms(series.positionErrorM, from, to);
}

/** Times of the offset fixes that reached the filter. Removed fixes never count. */
function offsetFixTimes(recording: Recording): Set<number> {
  return new Set(recording.fixes.filter((f) => f.kind === "offset").map((f) => f.tUs));
}

/** Every decision must line up with one fix that was not removed. */
function checkDecisionTimes(recording: Recording, gps: GpsDecisions): void {
  const sent = recording.fixes.filter((f) => f.kind !== "removed");
  if (sent.length !== gps.count || sent.some((f, i) => f.tUs !== gps.tUs[i])) {
    throw new RangeError("GPS decisions do not match the fixes sent to the filter");
  }
}

export function computeMetrics(recording: Recording, run: MethodRun, series: MethodSeries): MethodMetrics {
  checkDecisionTimes(recording, run.gps);
  const position = series.positionErrorM;
  const positionRmseM = rms(position);
  const headingRmseRad = rms(series.headingErrorRad);
  if (positionRmseM === null || headingRmseRad === null) throw new RangeError("no samples to score");
  const metrics: MethodMetrics = {
    positionRmseM,
    maxPositionErrorM: position.reduce((a, b) => Math.max(a, b), 0),
    finalPositionErrorM: position[position.length - 1]!,
    headingRmseRad,
    cleanAccepted: 0,
    cleanRejected: 0,
    faultAccepted: 0,
    faultRejected: 0,
    ignored: 0,
  };
  const offset = offsetFixTimes(recording);
  for (let i = 0; i < run.gps.count; i++) {
    const status = run.gps.status[i];
    const isFault = offset.has(run.gps.tUs[i]!);
    // Dead reckoning ignores every fix; the EKFs decide on every fix.
    if ((status === GPS_STATUS.IGNORED) !== (run.method === "dr")) {
      throw new RangeError("invalid GPS status for this method");
    }
    if (status === GPS_STATUS.IGNORED) metrics.ignored++;
    else if (status === GPS_STATUS.ACCEPTED) metrics[isFault ? "faultAccepted" : "cleanAccepted"]++;
    else if (status === GPS_STATUS.REJECTED) metrics[isFault ? "faultRejected" : "cleanRejected"]++;
    else throw new RangeError("unknown GPS status");
  }
  return metrics;
}

export interface SettlingResult {
  status: SettlingStatus;
  /** Reference time to the first sample of the qualifying dwell. Null if none. */
  startDelayS: number | null;
  /** Reference time to the last sample of the qualifying dwell. Null if none. */
  confirmationDelayS: number | null;
  /** Length of the observation window. */
  followupS: number;
}

/**
 * Finds the first stretch of the window in which position error stays at or
 * below limitM for a full dwell. `errors` is sampled on the evaluation grid from
 * t = 0. Both dwell endpoints count, so 2 s at 100 Hz needs 201 samples in a row.
 */
export function positionSettling(
  errors: ArrayLike<number>,
  window: Pick<RecoveryWindow, "referenceUs" | "observationEndUs">,
  limitM: number,
  dwellUs: number,
): SettlingResult {
  if (!(limitM > 0) || !Number.isFinite(limitM) || !(dwellUs > 0) || dwellUs % GRID_STEP_US !== 0) {
    throw new RangeError("invalid settling limit or dwell");
  }
  for (let i = 0; i < errors.length; i++) {
    if (!Number.isFinite(errors[i]!) || errors[i]! < 0) {
      throw new RangeError("settling needs finite nonnegative errors");
    }
  }
  const { referenceUs, observationEndUs } = window;
  const first = referenceUs / GRID_STEP_US;
  const last = observationEndUs / GRID_STEP_US;
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 0 || last < first || last >= errors.length) {
    throw new RangeError("settling window endpoints must be on the evaluation grid");
  }
  const result: SettlingResult = {
    status: "not_observed",
    startDelayS: null,
    confirmationDelayS: null,
    followupS: (observationEndUs - referenceUs) / 1e6,
  };
  if (observationEndUs - referenceUs < dwellUs) return { ...result, status: "insufficient_followup" };
  const required = dwellUs / GRID_STEP_US + 1;
  let consecutive = 0;
  for (let i = first; i <= last; i++) {
    consecutive = errors[i]! <= limitM ? consecutive + 1 : 0;
    if (consecutive < required) continue;
    const start = i - required + 1;
    result.status = start === first ? "within_limit_at_return" : "recovered";
    result.startDelayS = (start * GRID_STEP_US - referenceUs) / 1e6;
    result.confirmationDelayS = (i * GRID_STEP_US - referenceUs) / 1e6;
    break;
  }
  return result;
}

export interface GpsReturnResult {
  /** "not_applicable" for dead reckoning, which never uses GPS. */
  status: "accepted" | "not_observed" | "not_applicable";
  /** Reference time to the first accepted clean fix. Null if none. */
  firstCleanAcceptedDelayS: number | null;
  cleanSeen: number;
  cleanRejected: number;
}

/**
 * How the filter treated clean GPS inside the window, both endpoints included.
 * Accepting an offset fix does not count as GPS returning, and accepting a clean
 * fix does not mean that the position error has settled.
 */
export function gpsReturn(
  recording: Recording,
  run: Pick<MethodRun, "method" | "gps">,
  window: Pick<RecoveryWindow, "referenceUs" | "observationEndUs">,
): GpsReturnResult {
  const { gps, method } = run;
  checkDecisionTimes(recording, gps);
  const offset = offsetFixTimes(recording);
  let firstAcceptedUs: number | null = null;
  let cleanSeen = 0;
  let cleanRejected = 0;
  for (let i = 0; i < gps.count; i++) {
    const tUs = gps.tUs[i]!;
    if (tUs < window.referenceUs || tUs > window.observationEndUs || offset.has(tUs)) continue;
    cleanSeen++;
    if (gps.status[i] === GPS_STATUS.REJECTED) cleanRejected++;
    if (method !== "dr" && gps.status[i] === GPS_STATUS.ACCEPTED) firstAcceptedUs ??= tUs;
  }
  return {
    status: method === "dr" ? "not_applicable" : firstAcceptedUs === null ? "not_observed" : "accepted",
    firstCleanAcceptedDelayS: firstAcceptedUs === null ? null : (firstAcceptedUs - window.referenceUs) / 1e6,
    cleanSeen,
    cleanRejected,
  };
}

/** Index of the last GPS decision at or before timeS, or -1 before the first. */
export function nearestDecisionIndex(gps: Pick<GpsDecisions, "count" | "tUs">, timeS: number): number {
  // Whole microseconds, so 0.6 s still finds the fix stamped 600000.
  const tUs = Math.round(timeS * 1e6);
  let low = 0;
  let high = gps.count;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (gps.tUs[middle]! <= tUs) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

/** Number of rejections in a row ending at uptoIndex, or 0 if it was not rejected. */
export function rejectionStreak(gps: Pick<GpsDecisions, "count" | "status">, uptoIndex: number): number {
  const last = Math.min(uptoIndex, gps.count - 1);
  let i = last;
  while (i >= 0 && gps.status[i] === GPS_STATUS.REJECTED) i--;
  return last < 0 ? 0 : last - i;
}
