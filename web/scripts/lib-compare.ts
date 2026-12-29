/** Compares replays value by value and remembers the largest differences. */
import type { GpsDecisions, RawReplay } from "../src/core/contract.ts";
import { GPS_STATUS, STATE } from "../src/core/contract.ts";
import type { NativeReplay } from "./lib-golden.ts";

/** Largest difference seen for one kind of quantity. */
export class Spread {
  readonly name: string;
  /** What the absolute difference is divided by to get the scaled one. */
  readonly scale: string;
  readonly unit: string;
  abs = 0;
  scaled = 0;
  values = 0;
  different = 0;
  where = "";

  constructor(name: string, unit: string, scale: string) {
    this.name = name;
    this.unit = unit;
    this.scale = scale;
  }

  add(a: number, b: number, difference: number, scale: number, where: () => string): void {
    this.values++;
    if (a === b || (Number.isNaN(a) && Number.isNaN(b))) return;
    this.different++;
    let abs = Math.abs(difference);
    let scaled = abs / scale;
    // One-sided NaN, infinity or a zero scale must never look like agreement.
    if (!Number.isFinite(abs)) abs = Infinity;
    if (!Number.isFinite(scaled)) scaled = Infinity;
    if (abs > this.abs) this.abs = abs;
    if (scaled > this.scaled) {
      this.scaled = scaled;
      this.where = where();
    }
  }
}

/** Shortest signed turn, so 3.14159 and -3.14159 count as close headings. */
function turn(a: number, b: number): number {
  const d = a - b;
  return Math.abs(d) > Math.PI ? d - Math.sign(d) * 2 * Math.PI : d;
}

const relative = "max(1, |native|)";
const newSpreads = () => ({
  position: new Spread("position", "m", relative),
  yaw: new Spread("heading (shortest turn)", "rad", "1"),
  speed: new Spread("speed", "m/s", relative),
  rates: new Spread("yaw rate and gyro bias", "rad/s", relative),
  covariance: new Spread("covariance, 36 entries", "mixed", "sqrt(Pii Pjj)"),
  residual: new Spread("GPS residual", "m", "sqrt(Sii)"),
  innovation: new Spread("GPS innovation covariance S", "m^2", "sqrt(Sii Sjj)"),
  nis: new Spread("GPS NIS", "none", relative),
  snapshotState: new Spread("states before/after each fix", "mixed", relative),
  snapshotCov: new Spread("covariances before/after each fix", "mixed", "sqrt(Pii Pjj)"),
});
export type Spreads = ReturnType<typeof newSpreads>;

export class ReplayComparison {
  readonly spreads = newSpreads();
  /** Differences that no rounding argument can excuse. */
  readonly exactFailures: string[] = [];
  decisions = 0;
  /** Smallest |NIS - threshold| among gated decisions, in native output. */
  closestToGate = Infinity;

  /** `label` names the replay in messages. */
  add(label: string, native: NativeReplay, wasm: RawReplay, eventTimes: Float64Array): void {
    const n = eventTimes.length;
    if (wasm.count !== n || native.state.length !== n * 6 || wasm.state.length !== n * 6) {
      this.exactFailures.push(`${label}: expected one state per sensor event`);
      return;
    }
    if (wasm.tUs.some((t, i) => t !== eventTimes[i])) this.exactFailures.push(`${label}: event times differ`);
    const eventAt = (i: number) => () => `${label} at ${(eventTimes[i] / 1e6).toFixed(2)} s`;
    this.addStates(native.state, wasm.state, eventAt);
    if ((native.cov === null) !== (wasm.cov === null)) this.exactFailures.push(`${label}: covariance presence differs`);
    else if (native.cov && wasm.cov) this.addCovariances(this.spreads.covariance, native.cov, wasm.cov, eventAt);
    for (const key of ["accepted", "rejected", "ignored"] as const) {
      if (native.counts[key] !== wasm[key]) this.exactFailures.push(`${label}: ${key} GPS count differs`);
    }
    this.addGps(label, native.gps, wasm.gps);
  }

  private addStates(native: Float64Array, wasm: Float64Array, at: (i: number) => () => string): void {
    const { position, yaw, speed, rates } = this.spreads;
    for (let i = 0; i < native.length; i++) {
      const a = wasm[i];
      const b = native[i];
      const where = at((i / 6) | 0);
      const column = i % 6;
      if (column === STATE.YAW) yaw.add(a, b, turn(a, b), 1, where);
      else {
        const spread = column <= STATE.PY ? position : column === STATE.SPEED ? speed : rates;
        spread.add(a, b, a - b, Math.max(1, Math.abs(b)), where);
      }
    }
  }

  private addCovariances(
    spread: Spread,
    native: Float64Array,
    wasm: Float64Array,
    at: (i: number) => () => string,
  ): void {
    if (native.length !== wasm.length) {
      this.exactFailures.push(`${at(0)()}: ${spread.name} has a different length`);
      return;
    }
    for (let k = 0; k < native.length; k += 36) {
      const where = at(k / 36);
      for (let i = 0; i < 36; i++) {
        const row = (i / 6) | 0;
        const scale = Math.sqrt(native[k + row * 7] * native[k + (i % 6) * 7]);
        spread.add(wasm[k + i], native[k + i], wasm[k + i] - native[k + i], scale, where);
      }
    }
  }

  private addGps(label: string, native: GpsDecisions, wasm: GpsDecisions): void {
    if (native.count !== wasm.count) {
      this.exactFailures.push(`${label}: ${wasm.count} GPS decisions, native made ${native.count}`);
      return;
    }
    const { residual, innovation, nis, snapshotState, snapshotCov } = this.spreads;
    const same = (a: number, b: number) => a === b || (Number.isNaN(a) && Number.isNaN(b));
    const isDr = native.status.length > 0 && native.status[0] === GPS_STATUS.IGNORED;
    // Times and settings pass through without arithmetic on the state, so they
    // must match to the last bit. Dead reckoning reports no residual or gate values.
    const exact = ["tUs", "zx", "zy", "threshold", "sinceAcceptedS", "rejectionDurationS"] as const;
    for (let i = 0; i < native.count; i++) {
      const where = () => `${label}, fix at ${(native.tUs[i] / 1e6).toFixed(1)} s`;
      this.decisions++;
      if (native.status[i] !== wasm.status[i]) {
        this.exactFailures.push(
          `${where()}: decision ${wasm.status[i]} but native says ${native.status[i]} (1 accepted, 2 rejected)`,
        );
      }
      for (const key of exact) {
        // The native tool leaves the reading blank for dead reckoning.
        if (!same(native[key][i], wasm[key][i])) this.exactFailures.push(`${where()}: ${key} differs`);
      }
      const sxx = native.s00[i];
      const syy = native.s11[i];
      residual.add(wasm.rx[i], native.rx[i], wasm.rx[i] - native.rx[i], Math.sqrt(sxx), where);
      residual.add(wasm.ry[i], native.ry[i], wasm.ry[i] - native.ry[i], Math.sqrt(syy), where);
      innovation.add(wasm.s00[i], sxx, wasm.s00[i] - sxx, sxx, where);
      innovation.add(wasm.s01[i], native.s01[i], wasm.s01[i] - native.s01[i], Math.sqrt(sxx * syy), where);
      innovation.add(wasm.s11[i], syy, wasm.s11[i] - syy, syy, where);
      nis.add(wasm.nis[i], native.nis[i], wasm.nis[i] - native.nis[i], Math.max(1, native.nis[i]), where);
      if (label.endsWith("gated")) {
        this.closestToGate = Math.min(this.closestToGate, Math.abs(native.nis[i] - native.threshold[i]));
      }
    }
    const at = (i: number) => () => `${label}, fix at ${(native.tUs[i] / 1e6).toFixed(1)} s`;
    for (const key of ["pre", "post"] as const) {
      for (let i = 0; i < native[key].length; i++) {
        const a = wasm[key][i];
        const b = native[key][i];
        const difference = i % 6 === STATE.YAW ? turn(a, b) : a - b;
        snapshotState.add(a, b, difference, Math.max(1, Math.abs(b)), at((i / 6) | 0));
      }
    }
    if (!isDr) {
      this.addCovariances(snapshotCov, native.preCov, wasm.preCov, at);
      this.addCovariances(snapshotCov, native.postCov, wasm.postCov, at);
    }
  }

  failures(limits: Record<keyof Spreads, number>): string[] {
    const found = [...this.exactFailures];
    for (const key of Object.keys(this.spreads) as (keyof Spreads)[]) {
      const spread = this.spreads[key];
      if (!(spread.scaled <= limits[key])) {
        found.push(`${spread.name}: scaled difference ${spread.scaled.toExponential(2)} at ${spread.where}`);
      }
    }
    return found;
  }
}
