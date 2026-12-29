import type { GpsOffset, Outage, ScenarioSpec } from "../core/contract.ts";
import { DURATION_US } from "../core/contract.ts";
import { MAX_OFFSET_M, STEP_US, faultName, faultRange, toSeconds } from "./timeline-model.ts";

/** What a fault button did: the new faults, or only the reason it did nothing. */
export interface FaultEdit {
  faults: Pick<ScenarioSpec, "outages" | "offsets"> | null;
  message: string;
}

type Faults = Pick<ScenarioSpec, "outages" | "offsets">;

/** Time of the first GPS fix strictly after the playhead. */
export function nextFixUs(timeS: number): number {
  // Half a millisecond of slack, so 20.0 s never rounds back to its own fix.
  return (Math.floor((timeS * 1e6 + 500) / STEP_US) + 1) * STEP_US;
}

/** Faults end before endUs, so one starting at 60 s would cover nothing. */
export const canStartFault = (startUs: number) => startUs < DURATION_US;

export const NO_SHIFT = "The shift is 0 m, so nothing would change.";
export const OFFSET_LIMITS = `Use a distance from \u2212${MAX_OFFSET_M} to ${MAX_OFFSET_M} m.`;
export const TOO_LATE = "Move the playhead back to add a fault.";
export const SEED_HELP = "Use a whole number, 0 or higher.";
const overlaps = (a: Outage, b: Outage) => a.startUs < b.endUs && b.startUs < a.endUs;

/** Joins outages that overlap or touch. */
function mergeOutages(outages: readonly Outage[]): Outage[] {
  const merged: Outage[] = [];
  for (const next of [...outages].sort((a, b) => a.startUs - b.startUs)) {
    const last = merged.at(-1);
    if (last && next.startUs <= last.endUs) last.endUs = Math.max(last.endUs, next.endUs);
    else merged.push({ ...next });
  }
  return merged;
}

/** Removes one interval from an offset, leaving zero, one or two pieces. */
function cut(offset: GpsOffset, hole: Outage): GpsOffset[] {
  if (!overlaps(offset, hole)) return [offset];
  return [
    { ...offset, endUs: hole.startUs },
    { ...offset, startUs: hole.endUs },
  ].filter((piece) => piece.endUs > piece.startUs);
}

/** The offsets that remain once a newer one takes over the fixes it covers. */
export const cutOffsets = (offsets: readonly GpsOffset[], hole: Outage): GpsOffset[] =>
  offsets.flatMap((offset) => cut(offset, hole));

export function dropGps(faults: Faults, startUs: number, durationS: number): FaultEdit {
  if (!canStartFault(startUs)) return { faults: null, message: TOO_LATE };
  const added = span(startUs, durationS);
  if (faults.outages.some((o) => o.startUs <= added.startUs && added.endUs <= o.endUs)) {
    return { faults: null, message: `GPS is already dropped, ${range(added)}.` };
  }
  return {
    faults: { outages: mergeOutages([...faults.outages, added]), offsets: faults.offsets },
    message: `GPS dropped, ${range(added)}.`,
  };
}

/**
 * Adds (dx, dy) meters to the fixes in one interval. A new offset replaces an
 * older one where they overlap, because the simulator applies one at a time.
 * An outage always wins: a fix that never arrives cannot be moved.
 */
export function addOffset(
  faults: Faults,
  startUs: number,
  durationS: number | "one fix",
  dx: number,
  dy: number,
): FaultEdit {
  if (!canStartFault(startUs)) return { faults: null, message: TOO_LATE };
  const spike = durationS === "one fix";
  const added = { ...(spike ? { startUs, endUs: startUs + STEP_US } : span(startUs, durationS)), dx, dy };
  const outages = mergeOutages(faults.outages);
  const covering = outages.find((o) => o.startUs <= added.startUs && added.endUs <= o.endUs);
  if (covering) {
    return { faults: null, message: `No fix to move: GPS is dropped, ${range(covering)}.` };
  }
  const name = faultName({ kind: "offset", ...added });
  const next = { outages: faults.outages, offsets: [...cutOffsets(faults.offsets, added), added] };
  if (faultKey(next) === faultKey(faults)) return { faults: null, message: `That ${name.toLowerCase()} is already there.` };
  const when = spike ? `at ${toSeconds(startUs).toFixed(1)} s` : range(added);
  // One remark at most, so the answer keeps to its two lines.
  const partly = outages.some((o) => overlaps(o, added)) ? " GPS is dropped for part of it." : "";
  return { faults: next, message: `${name} added${spike ? "" : ","} ${when}.${replaced(faults.offsets, added) || partly}` };
}

/** Says which older offsets a new one took fixes from. */
function replaced(offsets: readonly GpsOffset[], added: Outage): string {
  const hit = offsets.filter((offset) => overlaps(offset, added));
  if (hit.length === 0) return "";
  if (hit.length > 1) return ` It replaces ${hit.length} older shifts.`;
  const older = hit[0]!;
  const whole = added.startUs <= older.startUs && older.endUs <= added.endUs;
  return ` It replaces ${whole ? "" : "part of "}the older ${faultName({ kind: "offset", ...older }).toLowerCase()}.`;
}

function span(startUs: number, durationS: number): Outage {
  const lengthUs = Math.max(1, Math.round((durationS * 1e6) / STEP_US)) * STEP_US;
  return { startUs, endUs: Math.min(DURATION_US, startUs + lengthUs) };
}

const range = (o: Outage) => faultRange({ kind: "outage", startUs: o.startUs, endUs: o.endUs });

/** Comparable text for a spec's faults, whatever order they are listed in. */
export function faultKey(faults: Faults): string {
  return JSON.stringify([
    faults.outages.map((o) => [o.startUs, o.endUs]).sort((a, b) => a[0]! - b[0]!),
    faults.offsets.map((o) => [o.startUs, o.endUs, o.dx, o.dy]).sort((a, b) => a[0]! - b[0]!),
  ]);
}

// ------------------------------------------------------------- typed values

export const isSeed = (value: number) => Number.isSafeInteger(value) && value >= 0;

/** A new demo seed, 1 to 9999, well clear of every seed used in a study. */
export function randomSeed(current: number): number {
  let seed = current;
  while (seed === current) seed = 1 + Math.floor(Math.random() * 9999);
  return seed;
}

// ------------------------------------------------------- the offset direction

const COMPASS = ["east", "north-east", "north", "north-west", "west", "south-west", "south", "south-east"];

/** "14.4 m to the south-east". East is world +x and north is world +y. */
export function describeOffset(dx: number, dy: number): string {
  const size = Math.hypot(dx, dy);
  if (!Number.isFinite(size) || size === 0) return "0 m";
  const sector = (Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) + 8) % 8;
  return `${size.toFixed(1)} m to the ${COMPASS[sector]}`;
}
