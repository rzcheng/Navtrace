/**
 * Checks the page's whole path, seed to metrics, against the Python generator,
 * the native binary and the Python evaluator.
 */
import type { MethodMetrics, Preset, RunResult, SensorLog } from "../src/core/contract.ts";
import { GRID_SIZE, GRID_STEP_US, METHODS, SENSOR } from "../src/core/contract.ts";
import { gpsReturn, positionSettling } from "../src/metrics/metrics.ts";
import { Spread } from "./lib-compare.ts";
import type { GoldenCase, GoldenMetrics, NativeReplay } from "./lib-golden.ts";

const relative = "max(1, |native|)";
const newSpreads = () => ({
  truth: new Spread("truth, all 5 columns", "mixed", relative),
  readings: new Spread("sensor readings and variances", "mixed", relative),
  position: new Spread("estimated position on the grid", "m", relative),
  covariance: new Spread("covariance on the grid", "mixed", "sqrt(Pii Pjj)"),
  nis: new Spread("GPS NIS", "none", relative),
  metrics: new Spread("RMSE, max, final, heading RMSE", "m, rad", relative),
});
export type PathSpreads = ReturnType<typeof newSpreads>;

const ERROR_METRICS: readonly [keyof MethodMetrics, keyof GoldenMetrics][] = [
  ["positionRmseM", "position_rmse_m"],
  ["maxPositionErrorM", "maximum_position_error_m"],
  ["finalPositionErrorM", "final_position_error_m"],
  ["headingRmseRad", "heading_rmse_rad"],
];
const COUNTS: readonly [keyof MethodMetrics, readonly (keyof GoldenMetrics)[]][] = [
  ["cleanAccepted", ["clean_gps_accepted"]],
  ["cleanRejected", ["clean_gps_rejected"]],
  ["faultAccepted", ["fault_gps_accepted"]],
  ["faultRejected", ["fault_gps_rejected"]],
  ["ignored", ["clean_gps_ignored", "fault_gps_ignored"]],
];

export class PathComparison {
  readonly spreads = newSpreads();
  readonly exactFailures: string[] = [];
  episodes = 0;
  decisions = 0;

  add(
    item: GoldenCase,
    result: RunResult,
    truth: Float64Array,
    sensors: SensorLog,
    native: Record<"dr" | "ekf" | "gated", NativeReplay>,
    preset: Preset | null,
    settling: { limitM: number; dwellUs: number },
  ): void {
    const fail = (text: string) => this.exactFailures.push(`${item.id}: ${text}`);
    this.addTruth(item, result, truth, fail);
    this.addSensors(item, result.recording.sensors, sensors, fail);

    const timesOf = (kind: string) => result.recording.fixes.filter((f) => f.kind === kind).map((f) => f.tUs);
    const sameTimes = (a: number[], b: number[]) => a.length === b.length && a.every((t, i) => t === b[i]);
    if (!sameTimes(timesOf("offset"), item.annotation.corrupted_gps_timestamps_us)) fail("offset fix labels differ");
    if (!sameTimes(timesOf("removed"), item.annotation.removed_gps_timestamps_us)) fail("removed fix labels differ");

    // Last event at each grid time, found from the native log on its own.
    const lastEvent = new Int32Array(GRID_SIZE).fill(-1);
    for (let i = 0; i < sensors.count; i++) lastEvent[sensors.tUs[i] / GRID_STEP_US] = i;

    for (const method of METHODS) {
      const { run, metrics, series } = result.methods[method];
      const reference = native[method];
      const golden = item.methods[method];
      const where = (k: number) => () => `${item.id} ${method} at ${(k * GRID_STEP_US) / 1e6} s`;
      for (let k = 0; k < GRID_SIZE; k++) {
        const event = lastEvent[k];
        for (const [column, values] of [run.px, run.py].entries()) {
          const b = reference.state[event * 6 + column];
          this.spreads.position.add(values[k], b, values[k] - b, Math.max(1, Math.abs(b)), where(k));
        }
        if (!run.cov || !reference.cov) continue;
        const at = event * 36;
        for (let i = 0; i < 36; i++) {
          const b = reference.cov[at + i];
          const scale = Math.sqrt(reference.cov[at + ((i / 6) | 0) * 7] * reference.cov[at + (i % 6) * 7]);
          this.spreads.covariance.add(run.cov[k * 36 + i], b, run.cov[k * 36 + i] - b, scale, where(k));
        }
      }
      if (run.gps.count !== reference.gps.count) fail(`${method} made a different number of GPS decisions`);
      for (let i = 0; i < run.gps.count; i++) {
        this.decisions++;
        if (run.gps.status[i] !== reference.gps.status[i]) {
          fail(`${method} decided differently on the fix at ${run.gps.tUs[i] / 1e6} s`);
        }
        const [a, b] = [run.gps.nis[i], reference.gps.nis[i]];
        this.spreads.nis.add(a, b, a - b, Math.max(1, b), () => `${item.id} ${method}, fix ${i}`);
      }
      for (const [ours, theirs] of ERROR_METRICS) {
        const [a, b] = [metrics[ours], golden.metrics[theirs]];
        this.spreads.metrics.add(a, b, a - b, Math.max(1, Math.abs(b)), () => `${item.id} ${method} ${ours}`);
      }
      for (const [ours, theirs] of COUNTS) {
        const expected = theirs.reduce((sum, key) => sum + golden.metrics[key], 0);
        if (metrics[ours] !== expected) fail(`${method} ${ours} is ${metrics[ours]}, Python counted ${expected}`);
      }

      const windows = preset?.recoveryWindows ?? [];
      if (windows.length !== golden.episodes.length) fail(`${method} has a different number of return windows`);
      windows.forEach((window, i) => {
        this.episodes++;
        const expected = golden.episodes[i];
        const settled = positionSettling(series.positionErrorM, window, settling.limitM, settling.dwellUs);
        const back = gpsReturn(result.recording, run, window);
        const pairs: [string, unknown, unknown][] = [
          ["id", window.id, expected.episode],
          ["reference time", window.referenceUs, expected.reference_us],
          ["end time", window.observationEndUs, expected.observation_end_us],
          ["settling status", settled.status, expected.settling_status],
          ["settling start", settled.startDelayS, expected.settling_start_delay_s],
          ["settling confirmation", settled.confirmationDelayS, expected.settling_confirmation_delay_s],
          ["follow-up", settled.followupS, expected.followup_s],
          ["GPS return status", back.status, expected.gps_return_status],
          ["first accepted fix", back.firstCleanAcceptedDelayS, expected.first_clean_gps_accepted_delay_s],
          ["clean fixes seen", back.cleanSeen, expected.return_window_clean_gps_seen],
          ["clean fixes rejected", back.cleanRejected, expected.return_window_clean_gps_rejected],
        ];
        for (const [name, a, b] of pairs) {
          if (a !== b) fail(`${method} ${window.id} ${name} is ${String(a)}, Python has ${String(b)}`);
        }
      });
    }
  }

  private addTruth(item: GoldenCase, result: RunResult, truth: Float64Array, fail: (text: string) => void): void {
    const { tUs, px, py, yaw, speed, yawRate } = result.recording.truth;
    if (tUs.length !== GRID_SIZE || truth.length !== GRID_SIZE * 6) return fail("truth has the wrong length");
    for (let i = 0; i < GRID_SIZE; i++) {
      if (tUs[i] !== truth[i * 6]) fail(`truth time ${i} differs`);
      for (const [column, values] of [px, py, yaw, speed, yawRate].entries()) {
        const b = truth[i * 6 + 1 + column];
        const where = () => `${item.id} at ${tUs[i] / 1e6} s`;
        this.spreads.truth.add(values[i], b, values[i] - b, Math.max(1, Math.abs(b)), where);
      }
    }
  }

  private addSensors(item: GoldenCase, ours: SensorLog, python: SensorLog, fail: (text: string) => void): void {
    if (ours.count !== python.count) return fail(`${ours.count} sensor events, Python made ${python.count}`);
    for (let i = 0; i < python.count; i++) {
      if (ours.tUs[i] !== python.tUs[i] || ours.kind[i] !== python.kind[i]) return fail(`sensor event ${i} differs`);
      for (const key of ["z1", "z2", "r11", "r12", "r22"] as const) {
        const [a, b] = [ours[key][i], python[key][i]];
        const kind = python.kind[i] === SENSOR.GPS ? "GPS" : python.kind[i] === SENSOR.WHEEL ? "wheel" : "gyro";
        const where = () => `${item.id} ${kind} at ${python.tUs[i] / 1e6} s`;
        this.spreads.readings.add(a, b, a - b, Math.max(1, Math.abs(b)), where);
      }
    }
  }

  failures(limits: Record<keyof PathSpreads, number>): string[] {
    const found = [...this.exactFailures];
    for (const key of Object.keys(this.spreads) as (keyof PathSpreads)[]) {
      const spread = this.spreads[key];
      if (!(spread.scaled <= limits[key])) {
        found.push(`${spread.name}: scaled difference ${spread.scaled.toExponential(2)} at ${spread.where}`);
      }
    }
    return found;
  }
}
