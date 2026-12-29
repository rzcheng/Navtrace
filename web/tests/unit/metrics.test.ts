import { describe, expect, it } from "vitest";
import type { GpsDecisions, GpsFix, MethodId, MethodRun, Recording, Truth } from "../../src/core/contract.ts";
import {
  computeMetrics,
  computeSeries,
  gpsReturn,
  nearestDecisionIndex,
  positionSettling,
  rejectionStreak,
  rmseOver,
  wrappedAngleDifference,
} from "../../src/metrics/metrics.ts";

const IGNORED = 0;
const ACCEPTED = 1;
const REJECTED = 2;
const none = new Float64Array(0);

function decisions(times: number[], status: number[]): GpsDecisions {
  return {
    count: times.length, tUs: Float64Array.from(times), status: Uint8Array.from(status),
    zx: none, zy: none, rx: none, ry: none, s00: none, s01: none, s11: none, nis: none, threshold: none,
    pre: none, post: none, preCov: none, postCov: none, sinceAcceptedS: none, rejectionDurationS: none,
  };
}

function truthOf(px: number[], py: number[], yaw: number[]): Truth {
  const zeros = new Float64Array(px.length);
  return {
    tUs: Float64Array.from(px, (_, i) => i * 10_000),
    px: Float64Array.from(px), py: Float64Array.from(py), yaw: Float64Array.from(yaw), speed: zeros, yawRate: zeros,
  };
}

function runOf(
  method: MethodId, px: number[], py: number[], yaw: number[], gps = decisions([], []), cov: Float64Array | null = null,
): MethodRun {
  const zeros = new Float64Array(px.length);
  return {
    method, px: Float64Array.from(px), py: Float64Array.from(py), yaw: Float64Array.from(yaw),
    speed: zeros, omega: zeros, bias: zeros, cov, gps,
  };
}

function recordingOf(truth: Truth, kinds: [number, GpsFix["kind"]][]): Recording {
  return {
    spec: { seed: 1, gpsNoiseStdM: 0.6, wheelNoiseStdMps: 0, gyroNoiseStdRadps: 0, gyroBiasRadps: 0, outages: [], offsets: [] },
    truth,
    sensors: {
      count: 0, tUs: none, kind: new Uint8Array(0), z1: none, z2: none, r11: none, r12: none, r22: none,
    },
    fixes: kinds.map(([tUs, kind]) => ({ tUs, x: 0, y: 0, kind })),
  };
}

const rest = truthOf([0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]);

describe("series", () => {
  it("measures position error as straight-line distance", () => {
    // Offsets (3, 4), (0, 0), (-6, 8), (0, 1) have lengths 5, 0, 10, 1.
    const series = computeSeries(rest, runOf("dr", [3, 0, -6, 0], [4, 0, 8, 1], [0, 0, 0, 0]));
    expect([...series.positionErrorM]).toEqual([5, 0, 10, 1]);
    expect(series.majorAxisM).toBeNull();
    expect(series.minorAxisM).toBeNull();
  });

  it("wraps heading error across the half turn to [-pi, pi)", () => {
    // 179 degrees estimated against -179 true is 2 degrees short, not 358 over.
    const degree = Math.PI / 180;
    expect(wrappedAngleDifference(179 * degree, -179 * degree)).toBeCloseTo(-2 * degree, 12);
    expect(wrappedAngleDifference(-179 * degree, 179 * degree)).toBeCloseTo(2 * degree, 12);
    expect(wrappedAngleDifference(Math.PI, 0)).toBe(-Math.PI);
    expect(wrappedAngleDifference(-Math.PI, 0)).toBe(-Math.PI);
    expect(wrappedAngleDifference(7 * Math.PI, 0)).toBeCloseTo(-Math.PI, 12);
    // Just below -pi: the remainder must not round up to +pi.
    expect(wrappedAngleDifference(-Math.PI - 4.5e-16, 0)).toBeLessThan(Math.PI);
    const series = computeSeries(truthOf([0], [0], [-3.1]), runOf("ekf", [0], [0], [3.1]));
    expect(series.headingErrorRad[0]).toBeCloseTo(6.2 - 2 * Math.PI, 12);
  });

  it("uses the px, py block of the covariance for the 95% semi-axes", () => {
    // Block [[5, 4], [4, 5]] has eigenvalues 9 and 1. The exact 95% threshold
    // for two degrees of freedom is -2 ln(0.05).
    const cov = new Float64Array(72).fill(99);
    for (const at of [0, 36]) {
      cov[at] = 5;
      cov[at + 1] = 4;
      cov[at + 6] = 4;
      cov[at + 7] = 5;
    }
    cov[36] = 4; // Second sample: independent axes, variances 4 and 0.25.
    cov[37] = 0;
    cov[42] = 0;
    cov[43] = 0.25;
    const scale = Math.sqrt(-2 * Math.log(0.05));
    const series = computeSeries(truthOf([0, 0], [0, 0], [0, 0]), runOf("ekf", [0, 0], [0, 0], [0, 0], undefined, cov));
    expect(series.majorAxisM![0]).toBeCloseTo(3 * scale, 10);
    expect(series.minorAxisM![0]).toBeCloseTo(1 * scale, 10);
    expect(series.majorAxisM![1]).toBeCloseTo(2 * scale, 10);
    expect(series.minorAxisM![1]).toBeCloseTo(0.5 * scale, 10);
  });

  it("refuses mismatched grids and nonfinite poses", () => {
    expect(() => computeSeries(rest, runOf("dr", [0], [0], [0]))).toThrow(/grid/);
    expect(() => computeSeries(rest, runOf("dr", [0, NaN, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]))).toThrow(/nonfinite/);
  });
});

describe("run metrics", () => {
  const recording = recordingOf(rest, [
    [0, "clean"], [200_000, "offset"], [400_000, "removed"], [600_000, "offset"], [800_000, "clean"], [1_000_000, "clean"],
  ]);
  const sent = [0, 200_000, 600_000, 800_000, 1_000_000];

  it("scores every sample, including the last", () => {
    // Position errors 5, 0, 10, 1: mean square 126 / 4 = 31.5.
    // Heading errors 0.1, -0.1, 0.3, 0.3: mean square 0.2 / 4 = 0.05.
    const run = runOf("gated", [3, 0, -6, 0], [4, 0, 8, 1], [0.1, -0.1, 0.3, 0.3],
      decisions(sent, [ACCEPTED, REJECTED, ACCEPTED, REJECTED, REJECTED]));
    const metrics = computeMetrics(recording, run, computeSeries(rest, run));
    expect(metrics.positionRmseM).toBeCloseTo(Math.sqrt(31.5), 12);
    expect(metrics.headingRmseRad).toBeCloseTo(Math.sqrt(0.05), 12);
    expect(metrics.maxPositionErrorM).toBe(10);
    expect(metrics.finalPositionErrorM).toBe(1);
    // The removed fix at 0.4 s appears in no count.
    expect(metrics).toMatchObject({ cleanAccepted: 1, cleanRejected: 2, faultAccepted: 1, faultRejected: 1, ignored: 0 });
  });

  it("counts every dead reckoning fix as ignored", () => {
    const run = runOf("dr", [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], decisions(sent, sent.map(() => IGNORED)));
    const metrics = computeMetrics(recording, run, computeSeries(rest, run));
    expect(metrics).toMatchObject({ cleanAccepted: 0, cleanRejected: 0, faultAccepted: 0, faultRejected: 0, ignored: 5 });
  });

  it("refuses decisions that do not match the fixes sent, or the method", () => {
    const score = (method: MethodId, times: number[], status: number[]) => {
      const run = runOf(method, [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], decisions(times, status));
      return () => computeMetrics(recording, run, computeSeries(rest, run));
    };
    expect(score("ekf", sent.slice(1), [1, 1, 1, 1])).toThrow(/do not match/);
    expect(score("ekf", [0, 200_000, 400_000, 800_000, 1_000_000], [1, 1, 1, 1, 1])).toThrow(/do not match/);
    expect(score("ekf", sent, [1, 1, 0, 1, 1])).toThrow(/status/);
    expect(score("dr", sent, [0, 0, 1, 0, 0])).toThrow(/status/);
  });

  it("averages rmseOver on the half-open interval", () => {
    const run = runOf("dr", [3, 0, -6, 0], [4, 0, 8, 1], [0, 0, 0, 0]);
    const series = computeSeries(rest, run);
    // Samples at 10 and 20 ms: sqrt((0 + 100) / 2). The one at 30 ms is excluded.
    expect(rmseOver(series, 10_000, 30_000)).toBeCloseTo(Math.sqrt(50), 12);
    expect(rmseOver(series, 0, 10_000)).toBe(5);
    expect(rmseOver(series, 5_000, 10_001)).toBe(0);
    expect(rmseOver(series, 10_000, 10_000)).toBeNull();
    expect(rmseOver(series, 90_000, 99_000)).toBeNull();
  });
});

describe("position settling", () => {
  // A 1 m limit held for 2 s on the 10 ms grid, window over the whole array.
  const settle = (errors: number[]) =>
    positionSettling(errors, { referenceUs: 0, observationEndUs: (errors.length - 1) * 10_000 }, 1, 2_000_000);
  const constant = (n: number, value: number) => new Array<number>(n).fill(value);

  it("accepts exactly 201 samples at exactly the limit", () => {
    expect(settle(constant(201, 1))).toEqual({
      status: "within_limit_at_return", startDelayS: 0, confirmationDelayS: 2, followupS: 2,
    });
  });

  it("does not accept 200 samples, which span only 1.99 s", () => {
    const result = settle([...constant(200, 0), 2, 2]);
    expect(result.status).toBe("not_observed");
    expect(result.startDelayS).toBeNull();
    expect(result.confirmationDelayS).toBeNull();
  });

  it("restarts the dwell after one bad sample", () => {
    const errors = constant(401, 0);
    errors[100] = 1.01;
    // Good again at 1.01 s, so 2 s in the limit is complete at 3.01 s.
    expect(settle(errors)).toMatchObject({ status: "recovered", startDelayS: 1.01, confirmationDelayS: 3.01 });
  });

  it("gives null delays, not zero, when it never settles", () => {
    expect(settle(constant(2001, 3))).toEqual({
      status: "not_observed", startDelayS: null, confirmationDelayS: null, followupS: 20,
    });
  });

  it("separates a window that is too short from a failure to settle", () => {
    expect(settle(constant(200, 0))).toEqual({
      status: "insufficient_followup", startDelayS: null, confirmationDelayS: null, followupS: 1.99,
    });
  });

  it("measures delays from the reference time and ignores samples outside the window", () => {
    // Good up to 1 s, bad until 2.5 s, good to the end at 6 s. Window 0.5 to 6 s.
    const errors = Array.from({ length: 601 }, (_, i) => (i <= 100 || i >= 250 ? 0.2 : 5));
    const window = { referenceUs: 500_000, observationEndUs: 6_000_000 };
    expect(positionSettling(errors, window, 1, 2_000_000)).toMatchObject({
      status: "recovered", startDelayS: 2, confirmationDelayS: 4,
    });
    // Ending one sample before the dwell completes at 4.5 s leaves it unobserved.
    expect(positionSettling(errors, { ...window, observationEndUs: 4_490_000 }, 1, 2_000_000).status).toBe("not_observed");
    expect(positionSettling(errors, { ...window, observationEndUs: 4_500_000 }, 1, 2_000_000).status).toBe("recovered");
  });

  it("refuses bad errors, windows and limits", () => {
    const good = constant(201, 0);
    const window = { referenceUs: 0, observationEndUs: 2_000_000 };
    expect(() => positionSettling([0, NaN, 0], { referenceUs: 0, observationEndUs: 20_000 }, 1, 10_000)).toThrow(/finite/);
    expect(() => positionSettling(good, { ...window, observationEndUs: 2_010_000 }, 1, 2_000_000)).toThrow(/grid/);
    expect(() => positionSettling(good, { ...window, referenceUs: 5_000 }, 1, 2_000_000)).toThrow(/grid/);
    expect(() => positionSettling(good, window, 0, 2_000_000)).toThrow(/limit/);
    expect(() => positionSettling(good, window, 1, 2_005_000)).toThrow(/dwell/);
  });
});

describe("GPS return", () => {
  const recording = recordingOf(rest, [
    [0, "clean"], [200_000, "removed"], [400_000, "offset"], [600_000, "clean"], [800_000, "clean"], [1_000_000, "clean"],
  ]);
  const times = [0, 400_000, 600_000, 800_000, 1_000_000];
  const window = { referenceUs: 400_000, observationEndUs: 1_000_000 };

  it("waits for a clean fix even if an offset one was accepted first", () => {
    const run = { method: "gated" as const, gps: decisions(times, [ACCEPTED, ACCEPTED, REJECTED, ACCEPTED, REJECTED]) };
    expect(gpsReturn(recording, run, window)).toEqual({
      status: "accepted", firstCleanAcceptedDelayS: 0.4, cleanSeen: 3, cleanRejected: 2,
    });
  });

  it("reports a delay of zero only for a clean fix accepted at the reference time", () => {
    const run = { method: "ekf" as const, gps: decisions(times, times.map(() => ACCEPTED)) };
    expect(gpsReturn(recording, run, { referenceUs: 600_000, observationEndUs: 1_000_000 })).toEqual({
      status: "accepted", firstCleanAcceptedDelayS: 0, cleanSeen: 3, cleanRejected: 0,
    });
  });

  it("gives null when every clean fix is rejected", () => {
    const run = { method: "gated" as const, gps: decisions(times, [ACCEPTED, ACCEPTED, REJECTED, REJECTED, REJECTED]) };
    expect(gpsReturn(recording, run, window)).toEqual({
      status: "not_observed", firstCleanAcceptedDelayS: null, cleanSeen: 3, cleanRejected: 3,
    });
  });

  it("does not apply to dead reckoning", () => {
    const run = { method: "dr" as const, gps: decisions(times, times.map(() => IGNORED)) };
    expect(gpsReturn(recording, run, window)).toEqual({
      status: "not_applicable", firstCleanAcceptedDelayS: null, cleanSeen: 3, cleanRejected: 0,
    });
  });
});

describe("decision lookup", () => {
  const gps = decisions([200_000, 400_000, 600_000, 800_000, 1_000_000], [REJECTED, ACCEPTED, REJECTED, REJECTED, ACCEPTED]);

  it("finds the last decision at or before a time", () => {
    expect(nearestDecisionIndex(gps, 0)).toBe(-1);
    expect(nearestDecisionIndex(gps, 0.199999)).toBe(-1);
    expect(nearestDecisionIndex(gps, 0.2)).toBe(0);
    expect(nearestDecisionIndex(gps, 0.59)).toBe(1);
    expect(nearestDecisionIndex(gps, 60)).toBe(4);
    expect(nearestDecisionIndex(decisions([], []), 5)).toBe(-1);
  });

  it("finds every fix from its own time in seconds", () => {
    const all = Array.from({ length: 301 }, (_, i) => i * 200_000);
    const full = decisions(all, all.map(() => ACCEPTED));
    all.forEach((t, i) => expect(nearestDecisionIndex(full, t / 1e6)).toBe(i));
    // Roundoff can leave a time just short of the fix, here 0.19999999999999998.
    expect(nearestDecisionIndex(full, 0.3 - 0.1)).toBe(1);
  });

  it("counts rejections in a row ending at the index", () => {
    expect([-1, 0, 1, 2, 3, 4].map((i) => rejectionStreak(gps, i))).toEqual([0, 1, 0, 1, 2, 0]);
    expect(rejectionStreak(gps, 99)).toBe(0);
    expect(rejectionStreak(decisions([], []), 3)).toBe(0);
  });
});
