import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import type { Preset, RunResult } from "../../src/core/contract.ts";
import { runScenario } from "../../src/core/pipeline.ts";
import { parsePresets, specFromSettings, withPreset } from "../../src/core/scenario.ts";
import type { Cited, Figure, TourStep, TourTrack } from "../../src/data/tour.ts";
import {
  MAIN_TRACK,
  SIDE_TRACK,
  TOUR_PRESET,
  digitsOf,
  liveText,
  nisParts,
  shownText,
  verdictAt,
} from "../../src/data/tour.ts";
import { loadEngine } from "../../src/engine/engine.ts";

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const TRACKS = [MAIN_TRACK, SIDE_TRACK];
const steps = TRACKS.flatMap((track) => track.steps.map((step): [string, TourTrack, TourStep] => [step.id, track, step]));
const plain = (text: string) => text.replaceAll("\u2212", "-");

const cited = steps.flatMap(([id, , step]) => [
  ...step.facts.map((c): [string, Cited] => [`${id}: ${c.text}`, c]),
  ...step.figures.flatMap((f): [string, Cited][] => (f.published ? [[`${id}: ${f.label}`, f.published]] : [])),
]);

describe("tour quotes", () => {
  it.each(cited)("%s is quoted exactly", (_name, c) => {
    expect(read(`docs/${c.doc}`).includes(c.quote), `"${c.quote}" is not in docs/${c.doc}`).toBe(true);
    // Whole numbers and words only, so 0 cannot be found inside 70001.
    const parts: string[] = plain(c.quote).match(/-?\d*\.?\d+|[A-Za-z]+/g) ?? [];
    expect(parts).toContain(plain(c.text));
  });

  it.each(steps)("%s: every digit in the prose has a source", (_id, _track, step) => {
    const prose = plain(`${step.heading} ${step.text}`).replace(/\bM\d\b/g, "");
    const sources = step.facts.map((c) => Number(plain(c.text)));
    // A correlation of -1 is its definition, not a result.
    if (step.id === "drift") sources.push(-1);
    for (const number of prose.match(/-?\d+(\.\d+)?/g) ?? []) expect(sources).toContain(Number(number));
  });

  it("writes printed numbers with a leading zero and a real minus sign", () => {
    expect(shownText(".02850")).toBe("0.02850");
    expect(shownText("\u2212.97377")).toBe("\u22120.97377");
    expect(shownText("-0.004381")).toBe("\u22120.004381");
    expect(shownText("48.044")).toBe("48.044");
  });
});

describe("tour steps", () => {
  it.each(steps)("%s plays forward inside the recording", (_id, _track, step) => {
    expect(step.fromS).toBeGreaterThanOrEqual(0);
    expect(step.toS).toBeGreaterThanOrEqual(step.fromS);
    expect(step.toS).toBeLessThanOrEqual(60);
    // Long enough to follow and short enough to wait for.
    const waitS = (step.toS - step.fromS) / step.speed;
    if (waitS > 0) expect(waitS).toBeGreaterThan(1.5);
    expect(waitS).toBeLessThan(8);
    // Every published value is on screen when the step comes to rest.
    for (const f of step.figures) expect(f.follows ? f.atS === step.toS : f.atS <= step.toS).toBe(true);
  });
});

describe("tour values from the compiled filter", () => {
  const results = new Map<number, RunResult>();
  beforeAll(async () => {
    const protocol = JSON.parse(read("scenarios/gps_faults.json"));
    const preset = parsePresets(protocol).find((p: Preset) => p.id === TOUR_PRESET)!;
    const engine = await loadEngine();
    for (const { seed } of TRACKS) {
      const spec = withPreset(specFromSettings(protocol.generator_settings, seed), preset);
      results.set(seed, runScenario(engine, spec, read("scenarios/filter.conf")));
    }
  });

  const figures = steps.flatMap(([id, track, step]) =>
    step.figures.map((f): [string, number, Figure] => [`${id}: ${f.label}`, track.seed, f]),
  );

  it.each(figures.filter(([, , f]) => f.published))("%s reproduces the published value", (_name, seed, f) => {
    const value = f.read(results.get(seed)!, f.atS);
    const { text } = f.published!;
    expect(typeof value === "number" ? liveText(value, digitsOf(text)) : value).toBe(shownText(text));
  });

  it.each(figures)("%s has a live value", (_name, seed, f) => {
    const value = f.read(results.get(seed)!, f.atS);
    expect(value).not.toBeNull();
    if (typeof value === "number") expect(Number.isFinite(value)).toBe(true);
  });

  it("matches the story told in words", () => {
    const main = results.get(70002)!;
    const side = results.get(70001)!;
    expect(verdictAt(main, 40)).toBe("accepted");
    expect(verdictAt(main, 45)).toBe("rejected");
    expect(verdictAt(side, 40)).toBe("rejected");
    expect(verdictAt(side, 45)).toBe("rejected");
    // No fix arrives during the outage.
    expect(verdictAt(main, 39.8)).toBeNull();
    // "Improved the heading and bias estimates": the first shifted fix, seed 70002.
    const { gps } = main.methods.gated.run;
    const first = gps.tUs.indexOf(40e6);
    const { yaw } = main.recording.truth;
    const bias = main.recording.spec.gyroBiasRadps;
    const off = (states: Float64Array, column: number, truth: number) => Math.abs(states[first * 6 + column]! - truth);
    expect(off(gps.post, 2, yaw[4000]!)).toBeLessThan(off(gps.pre, 2, yaw[4000]!));
    expect(off(gps.post, 5, bias)).toBeLessThan(off(gps.pre, 5, bias));
    // "Slowly further from it".
    const error = main.methods.gated.series.positionErrorM;
    expect(error[6000]!).toBeGreaterThan(error[4500]!);
    // The two parts of NIS add up to the whole.
    const parts = nisParts(side, 45)!;
    const { gps: other } = side.methods.gated.run;
    expect(parts.narrow + parts.wide).toBeCloseTo(other.nis[other.tUs.indexOf(45e6)]!, 8);
    expect(parts.wide.toFixed(5)).toBe("0.44188");
  });
});
