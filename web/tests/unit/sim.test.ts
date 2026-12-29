/**
 * The expected numbers here were printed by NumPy 2.2.6 and by the untouched
 * tools/generate_scenario.py. scripts/make-golden.py writes full recordings
 * for the wider comparison.
 */
import { describe, expect, it } from "vitest";
import type { Recording, ScenarioSpec } from "../../src/core/contract.ts";
import { GRID_SIZE, SENSOR } from "../../src/core/contract.ts";
import { parsePresets, specFromSettings, withPreset } from "../../src/core/scenario.ts";
import { NormalStream, spawnedSeedWords } from "../../src/sim/random.ts";
import { buildRecording } from "../../src/sim/recording.ts";
import protocol from "../../../scenarios/gps_faults.json";

const DEVELOPMENT_SEED = 20260921;
const LARGEST_SEED = 2 ** 53 - 1;
const base = specFromSettings(protocol.generator_settings, DEVELOPMENT_SEED);
const presets = parsePresets(protocol);
const preset = (id: string) => withPreset(base, presets.find((p) => p.id === id)!);

const draws = (seed: number, child: number, n: number) => {
  const stream = new NormalStream(seed, child);
  return Float64Array.from({ length: n }, () => stream.standardNormal());
};

/** Sensor rows as [tUs, kind, z1, z2, r11, r12, r22], like sensors.csv. */
const row = ({ sensors: s }: Recording, i: number) =>
  [s.tUs, s.kind, s.z1, s.z2, s.r11, s.r12, s.r22].map((column) => column[i]!);
const rows = (recording: Recording) => Array.from({ length: recording.sensors.count }, (_, i) => row(recording, i));
const gpsRow = (recording: Recording, tUs: number) =>
  rows(recording).find((r) => r[0] === tUs && r[1] === SENSOR.GPS);

/** Allows for sine and cosine libraries that differ in the last bit or two. */
const expectRow = (actual: number[] | undefined, expected: number[]) => {
  expect(actual).toHaveLength(expected.length);
  expected.forEach((value, i) => expect(Math.abs(actual![i]! - value)).toBeLessThan(5e-14));
};

describe("random numbers", () => {
  it("hashes seeds of one and two words like SeedSequence.spawn", () => {
    expect([...spawnedSeedWords(0, 2)]).toEqual([
      3241444873, 3830689794, 285037786, 2342166964, 453020029, 3312636547, 2975063604, 3289647562,
    ]);
    expect([...spawnedSeedWords(LARGEST_SEED, 2)]).toEqual([
      4208946537, 3859102877, 2224962602, 970121405, 946894774, 3281389886, 1219385482, 1254231277,
    ]);
  });

  it.each([
    [0, 0, [1.4436909546981256, -0.8959459763857414, 0.735955670177038]],
    [0, 1, [0.8050894723742356, -1.9120592174903859, -3.496649248417975]],
    [0, 2, [0.9420990037776027, -0.6984925204581627, 1.588505736021452]],
    [DEVELOPMENT_SEED, 0, [0.5346020146006574, -0.9442029011388251, 0.32332374898681665]],
    [DEVELOPMENT_SEED, 1, [-1.5480695065547292, 0.01700636028606219, -0.09486921778275494]],
    [DEVELOPMENT_SEED, 2, [1.2893341886337901, 1.5716054970932238, -0.7086552138326206]],
    [LARGEST_SEED, 0, [0.07638451963459654, -0.9383975338700234, 1.0784470888334112]],
    [LARGEST_SEED, 1, [2.076463695131968, -0.6497398826140286, 0.7926543947331137]],
    [LARGEST_SEED, 2, [1.3557190819844254, -1.0230027405096027, -1.095888324247586]],
  ])("matches the first NumPy draws of seed %d, stream %d", (seed, child, expected) => {
    expect([...draws(seed, child, 3)]).toEqual(expected);
  });

  it("matches 50,000 NumPy draws bit for bit, through tails and rejections", () => {
    const z = draws(DEVELOPMENT_SEED, 0, 50000);
    // Values past 3.654 only come from the tail branch. NumPy used 51,062 raw
    // draws here, so the wedge branch ran many times too; one slip in either
    // would shift every later value.
    expect(z[1029]).toBe(4.631638035768714);
    expect(z[21540]).toBe(-4.063205267652189);
    expect(z[40799]).toBe(4.8803253959657535);
    expect(z[49999]).toBe(-0.3558777678899337);
    let hash = 0x811c9dc5;
    for (const word of new Uint32Array(z.buffer)) hash = Math.imul(hash ^ word, 0x01000193) >>> 0;
    expect(hash).toBe(315425521);
  });

  it.each([-1, 0.5, 2 ** 53, Number.NaN])("refuses seed %d", (seed) => {
    expect(() => new NormalStream(seed, 0)).toThrow("Seed must be");
  });
});

describe("nominal recording", () => {
  const recording = buildRecording(base);

  it("matches rows from the Python generator", () => {
    expect(recording.sensors.count).toBe(7503);
    expectRow(row(recording, 0), [0, 0, 0.01927681611680526, 0, 6.4e-5, 0, 0]);
    expectRow(row(recording, 1), [0, 1, 1.4225965246722636, 0, 0.0025000000000000005, 0, 0]);
    expectRow(row(recording, 2), [0, 2, 0.773600513180274, 0.9429632982559343, 0.36, 0, 0.36]);
    expectRow(row(recording, 3750), [30000000, 0, -0.08497074005488738, 0, 6.4e-5, 0, 0]);
    expectRow(row(recording, 7501), [60000000, 1, 1.4790715454089316, 0, 0.0025000000000000005, 0, 0]);
    expectRow(row(recording, 7502), [60000000, 2, 73.00210343804915, 23.925188782704417, 0.36, 0, 0.36]);
  });

  it("matches the Python truth, with boundaries in the new segment", () => {
    const { tUs, px, py, yaw, speed, yawRate } = recording.truth;
    const at = (i: number) => [tUs, px, py, yaw, speed, yawRate].map((column) => column[i]!);
    expect(tUs).toHaveLength(GRID_SIZE);
    expectRow(at(1000), [10000000, 15, 0, 0, 1.5, 0.12]);
    expectRow(at(1500), [15000000, 22.058030917437943, 2.1833048136290207, 0.6000000000000001, 1.5, 0.12]);
    expectRow(at(2000), [20000000, 26.650488574590327, 7.970528069041579, 1.2000000000000002, 1.5, 0]);
    expectRow(at(4499), [44990000, 50.48491201981902, 30.850221015622004, -0.2990000000000004, 1.5, -0.1]);
    expectRow(at(6000), [60000000, 71.99431528649505, 24.19659072840382, -0.2999999999999998, 1.5, 0]);
  });

  it("orders events by time, then gyro, wheel, GPS, with no duplicates", () => {
    const { tUs, kind, count } = recording.sensors;
    for (let i = 1; i < count; ++i) {
      const later = tUs[i]! > tUs[i - 1]!;
      const sameTime = tUs[i]! === tUs[i - 1]! && kind[i]! > kind[i - 1]!;
      expect(later || sameTime).toBe(true);
    }
  });

  it("lists 301 clean fixes that equal the GPS rows", () => {
    const gps = rows(recording).filter((r) => r[1] === SENSOR.GPS);
    expect(recording.fixes).toHaveLength(301);
    expect(recording.fixes.map((f) => [f.tUs, f.x, f.y])).toEqual(gps.map((r) => [r[0], r[2], r[3]]));
    expect(recording.fixes.every((f) => f.kind === "clean")).toBe(true);
  });
});

describe("GPS faults", () => {
  const nominal = buildRecording(base);

  it("matches the Python early dropout with an offset return", () => {
    const recording = buildRecording(preset("dropout_offset"));
    expect(recording.sensors.count).toBe(7313);
    expectRow(gpsRow(recording, 40000000), [40000000, 2, 48.460854507484434, 27.006528894713455, 0.36, 0, 0.36]);
    // The offset is half-open, so the fix at 45 s is clean again.
    expectRow(gpsRow(recording, 45000000), [45000000, 2, 50.57042866447606, 30.399860646427992, 0.36, 0, 0.36]);
  });

  it("removes fixes on a half-open interval but remembers where they were", () => {
    const recording = buildRecording(preset("dropout"));
    const removed = recording.fixes.filter((f) => f.kind === "removed");
    expect(removed).toHaveLength(100);
    expect(removed[0]!.tUs).toBe(20000000);
    expect(removed.at(-1)!.tUs).toBe(39800000);
    expect(gpsRow(recording, 19800000)).toBeDefined();
    expect(gpsRow(recording, 20000000)).toBeUndefined();
    expect(gpsRow(recording, 40000000)).toBeDefined();
    recording.fixes.forEach((fix, i) => {
      expect([fix.tUs, fix.x, fix.y]).toEqual([nominal.fixes[i]!.tUs, nominal.fixes[i]!.x, nominal.fixes[i]!.y]);
    });
  });

  it.each(presets.map((p) => p.id))("changes only the faulted fixes in %s", (id) => {
    const recording = buildRecording(preset(id));
    const kindAt = new Map(recording.fixes.map((f) => [f.tUs, f.kind]));
    const untouched = (r: number[]) => r[1] !== SENSOR.GPS || kindAt.get(r[0]!) === "clean";
    expect(rows(recording).filter(untouched)).toEqual(rows(nominal).filter(untouched));
    expect(recording.truth).toEqual(nominal.truth);
    // Reported covariance never hints at a fault.
    expect(rows(recording).filter((r) => r[1] === SENSOR.GPS).every((r) => r[4] === 0.36 && r[6] === 0.36)).toBe(true);
  });

  it("lets an outage win over an offset, and the first of two offsets win", () => {
    const spec: ScenarioSpec = {
      ...base,
      outages: [{ startUs: 2000000, endUs: 3000000 }, { startUs: 9000000, endUs: 10000000 }],
      offsets: [
        { startUs: 2800000, endUs: 5000000, dx: 5, dy: -1 },
        { startUs: 4000000, endUs: 6000000, dx: 50, dy: 50 },
      ],
    };
    const { fixes } = buildRecording(spec);
    const shift = (tUs: number) => {
      const i = tUs / 200000;
      return [fixes[i]!.kind, fixes[i]!.x - nominal.fixes[i]!.x, fixes[i]!.y - nominal.fixes[i]!.y] as const;
    };
    expect(shift(2800000)).toEqual(["removed", 0, 0]);
    expect(shift(9800000)).toEqual(["removed", 0, 0]);
    const first = shift(4400000);
    expect(first[0]).toBe("offset");
    expect(first[1]).toBeCloseTo(5, 12);
    expect(first[2]).toBeCloseTo(-1, 12);
    const second = shift(5000000);
    expect(second[1]).toBeCloseTo(50, 12);
    expect(shift(6000000)[0]).toBe("clean");
  });
});

describe("settings", () => {
  it("scales noise without changing the underlying draws", () => {
    const quiet = buildRecording({ ...base, gyroNoiseStdRadps: 0.004, gyroBiasRadps: 0 });
    const loud = buildRecording({ ...base, gyroNoiseStdRadps: 0.04, gyroBiasRadps: 0 });
    expect(loud.sensors.z1[0]! / quiet.sensors.z1[0]!).toBeCloseTo(10, 12);
    expect(loud.fixes).toEqual(quiet.fixes);
  });

  it("refuses values the Python generator refuses", () => {
    expect(() => buildRecording({ ...base, gpsNoiseStdM: 0 })).toThrow("GPS noise");
    expect(() => buildRecording({ ...base, wheelNoiseStdMps: -1 })).toThrow("Wheel noise");
    expect(() => buildRecording({ ...base, gyroNoiseStdRadps: Number.NaN })).toThrow("Gyro noise");
    expect(() => buildRecording({ ...base, gyroBiasRadps: Number.POSITIVE_INFINITY })).toThrow("Gyro bias");
    expect(() => buildRecording({ ...base, seed: -3 })).toThrow("Seed must be");
  });
});
