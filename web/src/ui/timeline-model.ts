import type { GpsDecisions, ScenarioSpec } from "../core/contract.ts";
import { DURATION_US, GPS_STATUS } from "../core/contract.ts";

/** GPS arrives at 5 Hz, so faults sit on the same 0.2 s grid as the fixes. */
export const STEP_US = 200_000;
/** Largest offset the page offers, along each axis. */
export const MAX_OFFSET_M = 100;
export const FIX_COUNT = DURATION_US / STEP_US + 1;

/** One editable block: a GPS outage, or an offset added to every fix in it. */
export type Fault =
  | { kind: "outage"; startUs: number; endUs: number }
  | { kind: "offset"; startUs: number; endUs: number; dx: number; dy: number };

export type DragPart = "move" | "start" | "end";

export const toSeconds = (us: number) => us / 1e6;
/**
 * Clock time to 0.1 s, rounded down. Rounding up would show an event before it
 * has happened: 39.99 s is still in an outage that ends at 40.0 s. The small
 * extra keeps a value such as 8.2 from falling to 8.1 in floating point.
 */
export const clockText = (timeS: number) => (Math.floor(timeS * 10 + 1e-6) / 10).toFixed(1);
export const snap = (us: number) => Math.round(us / STEP_US) * STEP_US;
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

export function listFaults(spec: ScenarioSpec): Fault[] {
  return [
    ...spec.outages.map((o): Fault => ({ kind: "outage", ...o })),
    ...spec.offsets.map((o): Fault => ({ kind: "offset", ...o })),
  ].sort((a, b) => a.startUs - b.startUs);
}

export function toSpec(faults: readonly Fault[]): Pick<ScenarioSpec, "outages" | "offsets"> {
  return {
    outages: faults.flatMap((f) => (f.kind === "outage" ? [{ startUs: f.startUs, endUs: f.endUs }] : [])),
    offsets: faults.flatMap((f) =>
      f.kind === "offset" ? [{ startUs: f.startUs, endUs: f.endUs, dx: f.dx, dy: f.dy }] : [],
    ),
  };
}

export function sameFault(a: Fault, b: Fault): boolean {
  if (a.startUs !== b.startUs || a.endUs !== b.endUs) return false;
  if (a.kind === "outage" || b.kind === "outage") return a.kind === b.kind;
  return a.dx === b.dx && a.dy === b.dy;
}

/** Moves a block or one of its edges, on the grid and inside the recording. */
export function shiftFault(fault: Fault, part: DragPart, byUs: number): Fault {
  const { startUs, endUs } = fault;
  if (part === "start") {
    return { ...fault, startUs: clamp(snap(startUs + byUs), 0, endUs - STEP_US) };
  }
  if (part === "end") {
    return { ...fault, endUs: clamp(snap(endUs + byUs), startUs + STEP_US, DURATION_US) };
  }
  const length = endUs - startUs;
  const start = clamp(snap(startUs + byUs), 0, DURATION_US - length);
  return { ...fault, startUs: start, endUs: start + length };
}

/** Puts overlapping blocks on separate rows. Expects start order. */
export function assignRows(faults: readonly Fault[]): number[] {
  const rowEnds: number[] = [];
  return faults.map((fault) => {
    let row = rowEnds.findIndex((end) => end <= fault.startUs);
    if (row < 0) row = rowEnds.length;
    rowEnds[row] = fault.endUs;
    return row;
  });
}

const signed = (value: number) => String(value).replace("-", "\u2212");

/** An offset that covers a single fix is what the study calls a spike. */
export function faultName(fault: Fault): string {
  if (fault.kind === "outage") return "No GPS";
  return fault.endUs - fault.startUs <= STEP_US ? "Spike" : "Offset";
}

export function faultLabel(fault: Fault): string {
  const name = faultName(fault);
  return fault.kind === "outage" ? name : `${name} ${signed(fault.dx)}, ${signed(fault.dy)} m`;
}

export function faultRange(fault: Fault): string {
  return `${toSeconds(fault.startUs).toFixed(1)} to ${toSeconds(fault.endUs).toFixed(1)} s`;
}

/** One status per nominal fix. Fixes that never reached the filter stay 0. */
export function decisionsByFix(gps: GpsDecisions): Uint8Array {
  const status = new Uint8Array(FIX_COUNT);
  for (let i = 0; i < gps.count; i++) {
    const index = Math.round(gps.tUs[i]! / STEP_US);
    if (index < FIX_COUNT) status[index] = gps.status[i]!;
  }
  return status;
}

/** Text version of a decision strip, for screen readers. */
export function describeDecisions(status: Uint8Array): string {
  let accepted = 0;
  let rejected = 0;
  const runs: string[] = [];
  let runStart = -1;
  for (let i = 0; i <= status.length; i++) {
    const value = i < status.length ? status[i] : undefined;
    if (value === GPS_STATUS.ACCEPTED) accepted++;
    if (value === GPS_STATUS.REJECTED) {
      rejected++;
      if (runStart < 0) runStart = i;
    } else if (runStart >= 0) {
      const at = (index: number) => toSeconds(index * STEP_US).toFixed(1);
      runs.push(runStart === i - 1 ? `at ${at(runStart)} s` : `${at(runStart)} to ${at(i - 1)} s`);
      runStart = -1;
    }
  }
  const missing = status.length - accepted - rejected;
  const where = runs.length > 0 && runs.length <= 8 ? ` Rejected ${runs.join(", ")}.` : "";
  return `${accepted} GPS fixes accepted, ${rejected} rejected, ${missing} missing.${where}`;
}

/** Time of the nearest fix that reached the filter before or after timeS. */
export function neighbourFix(gps: GpsDecisions, timeS: number, direction: -1 | 1): number | null {
  const nowUs = timeS * 1e6;
  // Half a millisecond of slack, so stepping never lands on the same fix.
  if (direction > 0) {
    for (let i = 0; i < gps.count; i++) if (gps.tUs[i]! > nowUs + 500) return toSeconds(gps.tUs[i]!);
  } else {
    for (let i = gps.count - 1; i >= 0; i--) if (gps.tUs[i]! < nowUs - 500) return toSeconds(gps.tUs[i]!);
  }
  return null;
}
