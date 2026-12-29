import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import type { Engine, MethodId, SensorLog } from "../../src/core/contract.ts";
import { GPS_STATUS, GRID_SIZE, GRID_STEP_US, METHODS, SENSOR } from "../../src/core/contract.ts";
import { loadEngine, sampleOnGrid } from "../../src/engine/engine.ts";

const ROOT = new URL("../../../", import.meta.url);
const FILTER_CONF = readFileSync(new URL("scenarios/filter.conf", ROOT), "utf8");
const { GYRO, WHEEL, GPS } = SENSOR;

type Row = [tUs: number, kind: number, z1: number, z2?: number, r11?: number, r12?: number, r22?: number];

const gyro = (tUs: number, z = 0): Row => [tUs, GYRO, z, 0, 1e-4];
const wheel = (tUs: number, z = 1.5): Row => [tUs, WHEEL, z, 0, 0.0025];
const gps = (tUs: number, x: number, y: number): Row => [tUs, GPS, x, y, 0.25, 0, 0.25];

function makeLog(rows: Row[]): SensorLog {
  const column = (i: number) => Float64Array.from(rows, (row) => row[i] ?? 0);
  return {
    count: rows.length,
    tUs: column(0),
    kind: Uint8Array.from(rows, (row) => row[1]),
    z1: column(2),
    z2: column(3),
    r11: column(4),
    r12: column(5),
    r22: column(6),
  };
}

/** Straight driving at 1.5 m/s for `seconds`, with one absurd fix at 0.4 s. */
function straightLog(seconds: number): SensorLog {
  const rows: Row[] = [];
  for (let k = 0; k <= seconds * 100; k++) {
    const tUs = k * GRID_STEP_US;
    rows.push(gyro(tUs));
    if (k % 5 === 0) rows.push(wheel(tUs));
    if (k % 20 === 0) rows.push(k === 40 ? gps(tUs, 100, 100) : gps(tUs, tUs * 1.5e-6, 0));
  }
  return makeLog(rows);
}

let engine: Engine;
beforeAll(async () => {
  engine = await loadEngine();
});

const run = (method: MethodId, rows: Row[]) => engine.replay(method, makeLog(rows), FILTER_CONF);

describe("compiled estimator", () => {
  it("was built from the sources in this checkout", () => {
    expect(engine.info.kind).toBe("wasm");
    expect(engine.info.eigen).toBe("3.4.0");
    expect(Object.keys(engine.info.sources)).toEqual(
      expect.arrayContaining(["src/ekf.cpp", "src/replay.cpp", "src/io.cpp"]),
    );
    for (const [file, sha256] of Object.entries(engine.info.sources)) {
      expect(createHash("sha256").update(readFileSync(new URL(file, ROOT))).digest("hex"), file).toBe(sha256);
    }
  });

  it("holds the latest speed and turn rate in dead reckoning, and has no covariance", () => {
    const raw = run("dr", [gyro(0), wheel(0, 2), wheel(1_000_000, 10), gps(1_000_000, -100, 30)]);
    expect(raw.cov).toBeNull();
    expect([raw.accepted, raw.rejected, raw.ignored]).toEqual([0, 0, 1]);
    // The 10 m/s sample cannot act on the second before it: 2 m/s * 1 s = 2 m.
    expect(raw.state[3 * 6]).toBeCloseTo(2, 12);
    expect(raw.state[3 * 6 + 1]).toBe(0);
    expect(raw.gps.status[0]).toBe(GPS_STATUS.IGNORED);
    expect(raw.gps.tUs[0]).toBe(1_000_000);
    for (const column of [raw.gps.zx, raw.gps.nis, raw.gps.pre, raw.gps.postCov]) {
      expect(column.every(Number.isNaN)).toBe(true);
    }
  });

  it("applies a first fix with the textbook gain", () => {
    // One fix at t = 0 with prior and measurement variance 0.04 and 0.25 m^2.
    const raw = run("ekf", [gps(0, 0.3, -0.1)]);
    const s = 0.04 + 0.25;
    const gain = 0.04 / s;
    expect(raw.accepted).toBe(1);
    expect(raw.gps.s00[0]).toBeCloseTo(s, 14);
    expect(raw.gps.s01[0]).toBe(0);
    expect(raw.gps.nis[0]).toBeCloseTo((0.3 ** 2 + 0.1 ** 2) / s, 14);
    expect(raw.gps.post[0]).toBeCloseTo(gain * 0.3, 14);
    expect(raw.gps.post[1]).toBeCloseTo(gain * -0.1, 14);
    expect(raw.gps.postCov[0]).toBeCloseTo((1 - gain) * 0.04, 14);
    expect(raw.gps.sinceAcceptedS[0]).toBeNaN();
    expect(raw.state).toEqual(raw.gps.post);
    expect(raw.cov).toEqual(raw.gps.postCov);
  });

  it("leaves the state alone when the gate rejects a fix, and only then", () => {
    const log = straightLog(1);
    const gated = engine.replay("gated", log, FILTER_CONF);
    const ekf = engine.replay("ekf", log, FILTER_CONF);
    expect([gated.accepted, gated.rejected]).toEqual([5, 1]);
    expect([ekf.accepted, ekf.rejected]).toEqual([6, 0]);

    const i = 2; // Fixes at 0, 0.2 and 0.4 s.
    expect(gated.gps.status[i]).toBe(GPS_STATUS.REJECTED);
    expect(gated.gps.nis[i]).toBeGreaterThan(gated.gps.threshold[i]!);
    expect(gated.gps.zx[i]).toBe(100);
    expect(gated.gps.sinceAcceptedS[i]).toBeCloseTo(0.2, 12);
    const states = (raw: typeof gated, key: "pre" | "post") => raw.gps[key].slice(i * 6, (i + 1) * 6);
    const covs = (raw: typeof gated, key: "preCov" | "postCov") => raw.gps[key].slice(i * 36, (i + 1) * 36);
    expect(states(gated, "post")).toEqual(states(gated, "pre"));
    expect(covs(gated, "postCov")).toEqual(covs(gated, "preCov"));

    // Same numbers up to the decision; only the ungated filter then moves.
    expect(states(ekf, "pre")).toEqual(states(gated, "pre"));
    expect(ekf.gps.nis[i]).toBe(gated.gps.nis[i]);
    expect(states(ekf, "post")).not.toEqual(states(ekf, "pre"));
  });

  it("gives identical bytes on repeat runs", () => {
    const log = straightLog(2);
    for (const method of METHODS) {
      const first = engine.replay(method, log, FILTER_CONF);
      engine.replay("gated", straightLog(1), FILTER_CONF);
      expect(engine.replay(method, log, FILTER_CONF)).toStrictEqual(first);
    }
  });
});

describe("refused input", () => {
  const cases: [name: string, rows: Row[], reason: string][] = [
    ["out-of-order time", [gyro(10_000), gyro(0)], "sensor line 3: negative or out-of-order timestamp"],
    ["duplicate sensor", [gyro(0), gyro(0)], "sensor line 3: duplicate sensor at timestamp"],
    ["wrong same-time order", [wheel(0), gyro(0)], "sensor line 3: simultaneous order must be gyro, wheel, GPS"],
    ["long gap", [gyro(0), gyro(2_000_001)], "sensor line 3: event gap exceeds max_gap_s"],
    ["negative time", [gyro(-1)], "sensor line 2: invalid integer timestamp_us"],
    ["fractional time", [gyro(0.5)], "sensor line 2: invalid integer timestamp_us"],
    ["non-finite value", [gyro(0, Number.NaN)], "sensor line 2: invalid finite number: nan"],
    ["nonzero unused field", [[0, GYRO, 0, 1, 1e-4]], "sensor line 2: unused scalar CSV fields must be zero"],
    ["zero variance", [[0, WHEEL, 1, 0, 0]], "sensor line 2: invalid measurement/covariance"],
    ["indefinite GPS covariance", [[0, GPS, 0, 0, 1, 2, 1]], "sensor line 2: invalid measurement/covariance"],
    ["unknown sensor", [[0, 7, 0, 0, 1]], "sensor line 2: unknown sensor: 7"],
    ["no events", [], "empty sensor stream or read failure"],
  ];
  it.each(cases)("reports the C++ reason for %s", (_name, rows, reason) => {
    for (const method of METHODS) {
      expect(() => run(method, rows)).toThrowError(new Error(reason));
    }
  });

  it("reports a bad filter configuration and still works afterwards", () => {
    const replay = (conf: string) => () => engine.replay("ekf", makeLog([gyro(0)]), conf);
    expect(replay("")).toThrowError("missing config key: initial_px");
    expect(replay(`${FILTER_CONF}\nextra=1\n`)).toThrowError("unknown config key: extra");
    expect(replay(FILTER_CONF.replace("variance_px=0.04", "variance_px=-1"))).toThrowError(
      "invalid initial state, covariance, or filter configuration",
    );
    expect(replay(FILTER_CONF)().count).toBe(1);
  });
});

describe("sampleOnGrid", () => {
  it("takes the last same-time row at every grid time", () => {
    const log = straightLog(60);
    expect(log.count).toBe(6001 + 1201 + 301);
    for (const method of METHODS) {
      const raw = engine.replay(method, log, FILTER_CONF);
      const sampled = sampleOnGrid(raw);
      expect(sampled.px).toHaveLength(GRID_SIZE);
      // The three rows at t = 0 are gyro, wheel, GPS; the fix comes last.
      expect(sampled.px[0]).toBe(raw.state[2 * 6]);
      expect(sampled.px[1]).toBe(raw.state[3 * 6]);
      expect(sampled.bias[GRID_SIZE - 1]).toBe(raw.state[raw.count * 6 - 1]);
      if (method === "dr") expect(sampled.cov).toBeNull();
      else expect(sampled.cov!.slice(-36)).toEqual(raw.cov!.slice(-36));
    }
  });

  it("refuses to fill in a missing grid time", () => {
    const raw = run("dr", [gyro(0), gyro(20_000)]);
    expect(() => sampleOnGrid(raw)).toThrowError("replay has no row at the grid time 10000 us");
  });
});
