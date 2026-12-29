import type { GpsOffset, MethodId, PathId, RunResult } from "../core/contract.ts";
import { GPS_STATUS } from "../core/contract.ts";
import { GPS_STEP_US } from "../core/scenario.ts";

/**
 * What the newest GPS fix meant at the playhead.
 * "received" means a fix arrived but no filter that uses GPS is being followed.
 */
export type GpsState = "accepted" | "rejected" | "missing" | "received";

export interface GpsReading {
  state: GpsState;
  /** Seconds since the newest scheduled fix, 0 to 0.2. */
  ageS: number;
}

/** An offset that covers a single fix is what the M2 study calls a spike. */
export const isSpike = ({ startUs, endUs }: GpsOffset) => endUs - startUs <= GPS_STEP_US;

/** Index of the last entry at or before tUs, or -1. */
export function lastAtOrBefore(count: number, at: (i: number) => number, tUs: number): number {
  let low = 0;
  let high = count;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (at(mid) <= tUs) low = mid + 1;
    else high = mid;
  }
  return low - 1;
}

/**
 * The filter whose GPS decisions the robot reports. A comparison pane shows a
 * single filter, so it reports that one even while another is followed.
 */
export function watchedFilter(followed: PathId, methods: readonly MethodId[]): MethodId | null {
  if (followed !== "truth" && methods.includes(followed)) return followed;
  return methods.length === 1 ? methods[0]! : null;
}

export function readGps(result: RunResult, watched: MethodId | null, timeS: number): GpsReading {
  // Half a microsecond of slack absorbs rounding from seconds.
  const nowUs = timeS * 1e6 + 0.5;
  const { fixes } = result.recording;
  const fix = fixes[lastAtOrBefore(fixes.length, (i) => fixes[i]!.tUs, nowUs)];
  if (!fix) return { state: "missing", ageS: Infinity };

  const ageS = Math.max(0, (nowUs - fix.tUs) / 1e6);
  const decisions = watched ? result.methods[watched].run.gps : null;
  const last = decisions ? lastAtOrBefore(decisions.count, (i) => decisions.tUs[i]!, nowUs) : -1;
  const decided = decisions && last >= 0 && decisions.tUs[last] === fix.tUs ? decisions.status[last] : undefined;

  let state: GpsState = "received";
  if (fix.kind === "removed") state = "missing";
  else if (decided === GPS_STATUS.ACCEPTED) state = "accepted";
  else if (decided === GPS_STATUS.REJECTED) state = "rejected";

  return { state, ageS };
}

export interface GpsReport {
  /** What the robot itself shows. */
  robot: GpsReading;
  /** What each filter did, for its own sign. Empty when the robot says it all. */
  verdicts: ReadonlyMap<MethodId, GpsState>;
}

/**
 * Who says what about the newest fix. With one GPS filter on show the robot
 * reports its decision. With several, "GPS rejected" on the robot would read as
 * a fault of the fix itself, so once any filter turns one down the robot only
 * says that a fix arrived and each filter answers for itself.
 */
export function reportGps(
  result: RunResult,
  followed: PathId,
  methods: readonly MethodId[],
  visible: Record<PathId, boolean>,
  timeS: number,
): GpsReport {
  const shown = methods.filter((id) => id !== "dr" && visible[id]);
  if (shown.length < 2) return { robot: readGps(result, shown[0] ?? watchedFilter(followed, methods), timeS), verdicts: new Map() };
  const readings = shown.map((id) => [id, readGps(result, id, timeS)] as const);
  const first = readings[0]![1];
  if (!readings.some(([, { state }]) => state === "rejected")) return { robot: first, verdicts: new Map() };
  return { robot: { ...first, state: "received" }, verdicts: new Map(readings.map(([id, { state }]) => [id, state])) };
}
