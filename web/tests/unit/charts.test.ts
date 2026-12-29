import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import type { MethodRun, RunResult, Truth } from "../../src/core/contract.ts";
import { GRID_SIZE } from "../../src/core/contract.ts";
import { runScenario } from "../../src/core/pipeline.ts";
import { parsePresets, specFromSettings, withPreset } from "../../src/core/scenario.ts";
import { loadEngine } from "../../src/engine/engine.ts";
import {
  buildPanels,
  currentDecision,
  flattensEkf,
  formatValue,
  gateThreshold,
  outsideClaim,
  sampleIndex,
  scaleFor,
} from "../../src/charts/model.ts";
import { GAP, decimate, linearScale, logScale, runsWhere, spreadLabels } from "../../src/charts/scale.ts";

const ALL = { truth: true, dr: true, ekf: true, gated: true };

describe("decimation", () => {
  it("keeps a one-sample spike and a one-sample dip at any width", () => {
    const values = new Float64Array(GRID_SIZE).fill(1);
    values[1203] = 700;
    values[4801] = -3;
    for (const columns of [40, 210, 500, 1700]) {
      const kept = decimate(values, columns);
      expect(kept).toContain(1203);
      expect(kept).toContain(4801);
    }
  });

  it("keeps the smallest and largest value of every column", () => {
    // Deterministic but jagged.
    const values = Float64Array.from({ length: GRID_SIZE }, (_, i) => Math.sin(i * 12.9898) * ((i * 7919) % 101));
    const columns = 200;
    const kept = decimate(values, columns);
    const columnOf = (i: number) => Math.floor((i * columns) / (GRID_SIZE - 1));
    const extremes = (indices: Iterable<number>) => {
      const range = new Map<number, [number, number]>();
      for (const i of indices) {
        const [lo, hi] = range.get(columnOf(i)) ?? [Infinity, -Infinity];
        range.set(columnOf(i), [Math.min(lo, values[i]!), Math.max(hi, values[i]!)]);
      }
      return range;
    };
    expect(extremes(kept)).toEqual(extremes(values.keys()));
    expect(kept.length).toBeLessThanOrEqual(4 * (columns + 1));
    expect(kept).toEqual([...new Set(kept)].sort((a, b) => a - b));
    expect(kept[0]).toBe(0);
    expect(kept.at(-1)).toBe(GRID_SIZE - 1);
  });

  it("lifts the pen at wraps and missing values", () => {
    expect(decimate([170, 179, -179, -170], 4, 180)).toEqual([0, 1, GAP, 2, 3]);
    expect(decimate([1, NaN, NaN, 2], 4)).toEqual([0, GAP, 3]);
    expect(decimate([NaN, 1, NaN], 4)).toEqual([1]);
    // A wrap inside a single pixel column still breaks the line.
    expect(decimate([170, 179, -179, -170], 1, 180)).toEqual([0, 1, GAP, 2, 3]);
  });

  it("handles empty and single inputs", () => {
    expect(decimate([], 10)).toEqual([]);
    expect(decimate([5], 10)).toEqual([0]);
  });
});

describe("scales", () => {
  it("contains the data and zero, with round ticks", () => {
    for (const [min, max] of [[0, 35.2], [-0.0145, 0.0317], [0, 0.32], [-52, 3], [0, 0]] as const) {
      const scale = linearScale(min, max, 3);
      expect(scale.unit(min)).toBeGreaterThanOrEqual(0);
      expect(scale.unit(max)).toBeLessThanOrEqual(1);
      expect(scale.ticks.map((t) => t.value)).toContain(0);
      expect(scale.ticks.length).toBeGreaterThanOrEqual(2);
      expect(scale.ticks.length).toBeLessThanOrEqual(7);
    }
    expect(linearScale(0, 35.2, 3).ticks.map((t) => t.label)).toEqual(["0", "10", "20", "30"]);
    expect(linearScale(-0.0145, 0.0317, 3).ticks.map((t) => t.label)).toEqual(["0", "0.02"]);
  });

  it("spaces powers of ten evenly and holds small values on the floor", () => {
    const scale = logScale(0.01, 700, 6);
    expect(scale.ticks.map((t) => t.label)).toEqual(["\u22640.01", "0.1", "1", "10", "100"]);
    const gaps = scale.ticks.slice(1).map((t, i) => scale.unit(t.value) - scale.unit(scale.ticks[i]!.value));
    for (const gap of gaps) expect(gap).toBeCloseTo(gaps[0]!, 12);
    expect(scale.unit(0)).toBe(0);
    expect(scale.unit(700)).toBeLessThan(1);
  });
});

describe("layout helpers", () => {
  it("separates end labels without changing their order", () => {
    expect(spreadLabels([80, 80, 10], 13, 0, 90)).toEqual([77, 90, 10]);
    expect(spreadLabels([2, 1, 3], 13, 0, 90)).toEqual([14, 1, 27]);
  });

  it("finds inclusive runs", () => {
    const hit = [1, 0, 1, 1, 0, 1];
    expect(runsWhere(hit.length, (i) => hit[i] === 1)).toEqual([[0, 0], [2, 3], [5, 5]]);
    expect(runsWhere(0, () => true)).toEqual([]);
  });
});

describe("claimed ellipse", () => {
  it("catches an error across a long thin ellipse", () => {
    // Standard deviations 40 m along x and 0.5 m along y; the truth is at the origin.
    const zeros = new Float64Array(3);
    const truth = { tUs: Float64Array.of(0, 1, 2), px: zeros, py: zeros } as unknown as Truth;
    const cov = new Float64Array(3 * 36);
    for (let i = 0; i < 3; i++) {
      cov[i * 36] = 1600;
      cov[i * 36 + 7] = 0.25;
    }
    const run = { px: Float64Array.of(20, 0, 0), py: Float64Array.of(0, 5, 1.2), cov } as unknown as MethodRun;
    // 20 m along x is inside, 5 m along y is far outside, 1.2 m is just inside 1.22 m.
    expect([...outsideClaim(truth, run)!]).toEqual([0, 1, 0]);
  });
});

describe("panels from a real run", () => {
  let result: RunResult;
  beforeAll(async () => {
    const root = new URL("../../../scenarios/", import.meta.url);
    const faults = JSON.parse(readFileSync(new URL("gps_faults.json", root), "utf8"));
    const spikes = parsePresets(faults).find((p) => p.id === "spikes")!;
    const spec = withPreset(specFromSettings(faults.generator_settings, 20260921), spikes);
    result = runScenario(await loadEngine(), spec, readFileSync(new URL("filter.conf", root), "utf8"));
  });

  it("plots only visible methods that have the quantity", () => {
    const paths = (chart: Parameters<typeof buildPanels>[0], visible = ALL) =>
      buildPanels(chart, result, ["dr", "ekf", "gated"], visible).flatMap((p) => [...p.lines, ...p.dots].map((x) => x.path));
    expect(paths("error")).toEqual(["dr", "ekf", "gated"]);
    expect(paths("error", { ...ALL, dr: false })).toEqual(["ekf", "gated"]);
    expect(paths("bias")).toEqual(["truth", "ekf", "gated"]);
    expect(paths("nis")).toEqual(["ekf", "gated"]);
    expect(buildPanels("uncertainty", result, ["dr", "ekf", "gated"], ALL).map((p) => p.path)).toEqual(["ekf", "gated"]);
    expect(buildPanels("uncertainty", result, ["dr"], ALL)).toEqual([]);
  });

  it("takes the gate line from the filter's own output", () => {
    const [panel] = buildPanels("nis", result, ["gated"], ALL);
    expect(gateThreshold(panel!)).toBe(result.methods.gated.run.gps.threshold[0]);
  });

  it("offers the EKF scale only when dead reckoning flattens it", () => {
    const panels = buildPanels("error", result, ["dr", "ekf", "gated"], ALL);
    expect(flattensEkf(panels)).toBe(true);
    expect(flattensEkf(buildPanels("error", result, ["ekf", "gated"], ALL))).toBe(false);
    expect(flattensEkf(buildPanels("error", result, ["dr"], ALL))).toBe(false);
    const fitted = scaleFor("error", panels, 3, true);
    expect(fitted.unit(result.methods.ekf.metrics.maxPositionErrorM)).toBeLessThanOrEqual(1);
    expect(fitted.unit(result.methods.dr.metrics.maxPositionErrorM)).toBeGreaterThan(1);
  });

  it("reads the sample and the fix under a time", () => {
    expect(sampleIndex(0, GRID_SIZE)).toBe(0);
    expect(sampleIndex(28.29, GRID_SIZE)).toBe(2829);
    expect(sampleIndex(60, GRID_SIZE)).toBe(6000);
    const { gps } = result.methods.gated.run;
    expect(gps.tUs[currentDecision(gps, 0.6)]).toBe(600_000);
    expect(gps.tUs[currentDecision(gps, 0.79)]).toBe(600_000);
    const outage = { ...gps, count: 1 };
    expect(currentDecision(outage, 0.1)).toBe(0);
    expect(currentDecision(outage, 0.2)).toBe(-1);
  });

  it("formats values without hiding small NIS", () => {
    expect(formatValue("nis", 0.000601)).toBe("0.00060");
    expect(formatValue("heading", -1.31)).toBe("\u22121.3");
    expect(formatValue("error", NaN)).toBe("n/a");
  });
});
