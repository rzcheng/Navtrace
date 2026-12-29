/**
 * The guided tour of the M2 failure: what each step shows, and the published
 * numbers it is compared with.
 *
 * Every `text` below is a number exactly as a report prints it, and `quote` is
 * the piece of that report it was copied from. tests/unit/tour.test.ts checks
 * the quotes, checks that a rerun gives the same value at the printed
 * precision, and checks that every digit in a step's prose has a source.
 *
 * Live values are read from the finished run by the functions here, so the page
 * and the test look at the same quantities. Lengths are meters, angles radians.
 */
import type { ChartId } from "../charts/model.ts";
import type { MethodId, MethodRun, PathId, RecoveryWindow, RunResult, StageFocus } from "../core/contract.ts";
import { GPS_STATUS, GRID_SIZE } from "../core/contract.ts";
import { gpsReturn, nearestDecisionIndex } from "../metrics/metrics.ts";
import type { DocName } from "./published.ts";

export const TOUR_PRESET = "dropout_offset";

/** GPS is good again from here on, in both recordings. */
export const RETURN_S = 45;
const RETURN_WINDOW: Pick<RecoveryWindow, "referenceUs" | "observationEndUs"> = {
  referenceUs: RETURN_S * 1e6,
  observationEndUs: 60_000_000,
};

export interface Cited {
  doc: DocName;
  /** Exact piece of the report, on one line. */
  quote: string;
  /** The value as the report prints it. */
  text: string;
}

const cite = (doc: DocName, quote: string, text: string): Cited => ({ doc, quote, text });

/** A printed number for display: with a leading zero if the report left it out. */
export const shownText = (text: string) => text.replace(/^([-\u2212]?)\./, "$10.").replace("-", "\u2212");

/** Digits after the point in a printed number. */
export const digitsOf = (text: string) => (text.split(".")[1] ?? "").length;

/** A live value written like a printed one. */
export const liveText = (value: number, digits: number) => value.toFixed(digits).replace("-", "\u2212");

/** One measured quantity: live from the run, with the published value if there is one. */
export interface Figure {
  label: string;
  unit: string;
  /** The moment the published value belongs to, in seconds. */
  atS: number;
  /** True if the live value follows the playhead, false if it belongs to atS alone. */
  follows: boolean;
  /** Digits for the live value when nothing is published. */
  digits?: number;
  published?: Cited;
  read(result: RunResult, timeS: number): number | string | null;
}

export interface TourStep {
  id: string;
  heading: string;
  /** One or two short sentences. The scene, the figures and the chart say the rest. */
  text: string;
  /** Sources for the numbers in `text`. */
  facts: readonly Cited[];
  /** Playback runs from fromS to toS and stops there by itself. */
  fromS: number;
  toS: number;
  speed: number;
  focus: StageFocus;
  paths: readonly PathId[];
  /**
   * The filter whose GPS decisions are marked on the track. Default: gated.
   */
  followed?: MethodId;
  figures: readonly Figure[];
  /** Null where the stage and the published table already make the point. */
  chart: { id: ChartId; methods: readonly MethodId[] } | null;
}

export interface TourTrack {
  id: "main" | "side";
  name: string;
  seed: number;
  steps: readonly TourStep[];
}

// ----------------------------------------------------- reading the live run

const sample = (timeS: number) => Math.min(GRID_SIZE - 1, Math.max(0, Math.floor(timeS * 100 + 1e-6)));

/** Entry (row, col) of the 6x6 covariance at the playhead. */
function covAt(run: MethodRun, timeS: number, row: number, col: number): number | null {
  return run.cov ? run.cov[sample(timeS) * 36 + row * 6 + col]! : null;
}
const stdAt = (index: number) => (result: RunResult, timeS: number) => {
  const variance = covAt(result.methods.gated.run, timeS, index, index);
  return variance === null ? null : Math.sqrt(variance);
};
const YAW = 2;
const RATE = 4;
const BIAS = 5;

function correlation(result: RunResult, timeS: number): number | null {
  const { run } = result.methods.gated;
  const shared = covAt(run, timeS, RATE, BIAS);
  const a = stdAt(RATE)(result, timeS);
  const b = stdAt(BIAS)(result, timeS);
  return shared === null || !a || !b ? null : shared / (a * b);
}

/** Eigenvalues of a symmetric 2x2 matrix, smaller first. */
function eigenvalues(a: number, b: number, c: number): [number, number] {
  const mean = (a + c) / 2;
  const spread = Math.hypot((a - c) / 2, b);
  return [mean - spread, mean + spread];
}

const errorOf = (method: MethodId) => (result: RunResult, timeS: number) =>
  result.methods[method].series.positionErrorM[sample(timeS)]!;
const axisOf = (axis: "majorAxisM" | "minorAxisM") => (result: RunResult, timeS: number) =>
  result.methods.gated.series[axis]?.[sample(timeS)] ?? null;

/** The gated filter's decision on the fix stamped timeS, or -1 if none came. */
function decisionAt(result: RunResult, timeS: number): number {
  const { gps } = result.methods.gated.run;
  const i = nearestDecisionIndex(gps, timeS);
  return i >= 0 && gps.tUs[i] === Math.round(timeS * 1e6) ? i : -1;
}

/** NIS of that fix split along the axes of S: the parts add up to NIS. */
export function nisParts(result: RunResult, timeS: number): { narrow: number; wide: number } | null {
  const i = decisionAt(result, timeS);
  if (i < 0) return null;
  const { gps } = result.methods.gated.run;
  const [a, b, c] = [gps.s00[i]!, gps.s01[i]!, gps.s11[i]!];
  const [low, high] = eigenvalues(a, b, c);
  // Direction of the wide axis, then the residual along and across it.
  const angle = 0.5 * Math.atan2(2 * b, a - c);
  const along = gps.rx[i]! * Math.cos(angle) + gps.ry[i]! * Math.sin(angle);
  const across = gps.ry[i]! * Math.cos(angle) - gps.rx[i]! * Math.sin(angle);
  return { narrow: (across * across) / low, wide: (along * along) / high };
}

const gpsValue = (pick: "nis" | "threshold") => (result: RunResult, timeS: number) => {
  const i = decisionAt(result, timeS);
  return i < 0 ? null : result.methods.gated.run.gps[pick][i]!;
};

/** What the gated filter did with the fix stamped timeS. */
export function verdictAt(result: RunResult, timeS: number): "accepted" | "rejected" | null {
  const i = decisionAt(result, timeS);
  const status = i < 0 ? null : result.methods.gated.run.gps.status[i];
  return status === GPS_STATUS.ACCEPTED ? "accepted" : status === GPS_STATUS.REJECTED ? "rejected" : null;
}

/** Shifted fixes the gated filter accepted up to timeS. */
function shiftedAccepted(result: RunResult, timeS: number): number {
  const { gps } = result.methods.gated.run;
  const shifted = new Set(result.recording.fixes.filter((f) => f.kind === "offset").map((f) => f.tUs));
  let n = 0;
  for (let i = 0; i <= nearestDecisionIndex(gps, timeS); i++) {
    if (gps.status[i] === GPS_STATUS.ACCEPTED && shifted.has(gps.tUs[i]!)) n++;
  }
  return n;
}

/** Good fixes the gated filter has rejected since GPS recovered at 45 s. */
function goodRejected(result: RunResult, timeS: number): number {
  const untilUs = Math.round(timeS * 1e6);
  if (untilUs < RETURN_WINDOW.referenceUs) return 0;
  return gpsReturn(result.recording, result.methods.gated.run, { ...RETURN_WINDOW, observationEndUs: untilUs }).cleanRejected;
}

// ---------------------------------------------------------- published values

const M2 = "m2_results.md";
const M3 = "m3_results.md";
const PROTOCOL = "m2_protocol.md";

const FAULTS = "Remove GPS in [2,40) s, then add (6,-4) m in [40,45) s | 45 s |";
const FIRST_SHIFTED = "| 40 s, first offset fix | 1.20151, 969.36754 | 1.45379, \u221216.73221 | 1.75904, 0.28881 | 2.04786, accepted |";
const FIRST_GOOD = "| 45 s, first clean fix | 0.372240, 0.379092 | signs/basis in event table | 56.43615, 112.58970 | 169.02585, rejected |";
const ROW_70002 = "| 70002 | 25 | 169.026 | 8.991 | 1.779 |";
const ROW_70001 = "| 70001 | 0 | 75.484 | 48.044 | 3.328 |";
const LIMIT = cite(M2, "The threshold remained 9.21034.", "9.21034");
const ALL_REJECTED = "In early dropout, all three gated runs rejected all 76 clean fixes from 45\u201360 s.";
const NEITHER = "- Early dropout + offset return: neither EKF met the criterion during the";
const SETTLE_RULE = "Position settling is error <=1 m for a full 2 s on the 100 Hz grid, measured";

const limitFigure = (atS: number): Figure => ({
  label: "Gate limit",
  unit: "",
  atS,
  follows: false,
  published: LIMIT,
  read: gpsValue("threshold"),
});

// ----------------------------------------------------------------- main tour

export const MAIN_TRACK: TourTrack = {
  id: "main",
  name: "Seed 70002",
  seed: 70002,
  steps: [
    {
      id: "start",
      heading: "It starts with only two seconds of GPS",
      text:
        "The magenta robot is the position an EKF estimates from GPS, wheels and gyro. GPS stops after 2 s, too soon to learn the gyro\u2019s bias, its small constant error.",
      facts: [cite(PROTOCOL, FAULTS, "2")],
      fromS: 0,
      toS: 1.99,
      speed: 0.5,
      focus: { x: 2, y: 0, radiusM: 5.5 },
      paths: ["truth", "gated"],
      figures: [
        {
          label: "Gyro bias uncertainty",
          unit: "1\u03c3, rad/s",
          atS: 1.99,
          follows: true,
          published: cite(M3, "and bias std .02850 rad/s. Yaw errors/stds are .08058/.09128 and \u2212.02349/.09119", ".02850"),
          read: stdAt(BIAS),
        },
        {
          label: "Heading uncertainty",
          unit: "1\u03c3, rad",
          atS: 1.99,
          follows: true,
          published: cite(M3, "and bias std .02850 rad/s. Yaw errors/stds are .08058/.09128 and \u2212.02349/.09119", ".09119"),
          read: stdAt(YAW),
        },
      ],
      chart: { id: "uncertainty", methods: ["gated"] },
    },
    {
      id: "drift",
      heading: "Turning and gyro bias look the same",
      text:
        "The gyro reads turn rate plus bias as one number. Without GPS the filter cannot split them, so its heading gets less certain every second.",
      facts: [],
      fromS: 1.99,
      toS: 20,
      speed: 4,
      focus: { x: 15, y: 4, radiusM: 16 },
      paths: ["truth", "gated"],
      figures: [
        {
          label: "Correlation of rate and bias at 1.99 s",
          unit: "",
          atS: 1.99,
          follows: false,
          published: cite(M3, "At 1.99 s in consumed seeds 70001/70002, rate/bias correlation is about \u2212.97377", "\u2212.97377"),
          read: correlation,
        },
        {
          label: "Heading uncertainty",
          unit: "1\u03c3, rad",
          atS: 20,
          follows: true,
          digits: 3,
          read: stdAt(YAW),
        },
      ],
      chart: { id: "uncertainty", methods: ["gated"] },
    },
    {
      id: "ellipse",
      heading: "The uncertainty grows long and thin",
      text:
        "The ellipse is where the filter thinks it could be. An uncertain heading stretches it sideways, while the wheels keep the other direction narrow.",
      facts: [],
      fromS: 20,
      toS: 39.99,
      speed: 5,
      focus: { x: 35, y: 32, radiusM: 40 },
      paths: ["truth", "gated"],
      figures: [
        {
          label: "Ellipse half-length",
          unit: "m",
          atS: 39.99,
          follows: true,
          digits: 1,
          read: axisOf("majorAxisM"),
        },
        { label: "Ellipse half-width", unit: "m", atS: 39.99, follows: true, digits: 1, read: axisOf("minorAxisM") },
      ],
      chart: { id: "uncertainty", methods: ["gated"] },
    },
    {
      id: "accepted",
      heading: "The first fix back is wrong, and it passes",
      text:
        "At 40 s GPS returns, shifted by (6,\u00a0\u22124)\u00a0m. The gate rejects surprising fixes, scored by NIS, but the filter is so unsure that this one scores low.",
      facts: [cite(PROTOCOL, FAULTS, "40"), cite(PROTOCOL, FAULTS, "6"), cite(PROTOCOL, FAULTS, "-4")],
      fromS: 39,
      toS: 40,
      speed: 0.5,
      focus: { x: 42, y: 32, radiusM: 17 },
      paths: ["truth", "gated"],
      figures: [
        {
          label: "NIS at 40 s",
          unit: "",
          atS: 40,
          follows: false,
          published: cite(M3, FIRST_SHIFTED, "2.04786"),
          read: gpsValue("nis"),
        },
        limitFigure(40),
      ],
      chart: { id: "nis", methods: ["gated"] },
    },
    {
      id: "confident",
      heading: "Now it is confident in the wrong place",
      text:
        "The shifted fixes agree with each other, so all of them get in. Each one shrinks the ellipse around a position that is wrong.",
      facts: [],
      fromS: 40,
      toS: 44.8,
      speed: 1,
      focus: { x: 49.5, y: 29, radiusM: 10 },
      paths: ["truth", "gated"],
      figures: [
        {
          label: "Position error",
          unit: "m",
          atS: 44.8,
          follows: true,
          published: cite(M3, "covariance contracts. By 44.8 s position error is 7.3922 m, marginal position", "7.3922"),
          read: errorOf("gated"),
        },
        {
          label: "Shifted fixes accepted",
          unit: "",
          atS: 44.8,
          follows: true,
          published: cite(M2, ROW_70002, "25"),
          read: shiftedAccepted,
        },
      ],
      chart: { id: "uncertainty", methods: ["gated"] },
    },
    {
      id: "rejected",
      heading: "Good GPS returns, and the gate rejects it",
      text:
        "At 45 s GPS is good again, but the filter is so sure of itself that good fixes score far above the limit. The gate cannot tell which is wrong.",
      facts: [cite(PROTOCOL, FAULTS, "45")],
      fromS: 44,
      toS: 45,
      speed: 0.5,
      focus: { x: 53, y: 29, radiusM: 7 },
      paths: ["truth", "gated"],
      figures: [
        {
          label: "NIS at 45 s",
          unit: "",
          atS: 45,
          follows: false,
          published: cite(M3, FIRST_GOOD, "169.02585"),
          read: gpsValue("nis"),
        },
        limitFigure(45),
      ],
      chart: { id: "nis", methods: ["gated"] },
    },
    {
      id: "lockout",
      heading: "Every good fix after that is rejected too",
      text:
        "A rejected fix corrects nothing, so the filter stays in the wrong place and rejects the next one. It does not recover in this run, which ends at 60 s.",
      facts: [cite(M2, ALL_REJECTED, "60")],
      fromS: 45,
      toS: 60,
      speed: 2,
      focus: { x: 66, y: 24, radiusM: 18 },
      paths: ["truth", "gated"],
      figures: [
        {
          label: "Good fixes rejected",
          unit: "",
          atS: 60,
          follows: true,
          published: cite(M2, ALL_REJECTED, "76"),
          read: goodRejected,
        },
        {
          label: "Position error, gated EKF",
          unit: "m",
          atS: 60,
          follows: true,
          published: cite(M2, ROW_70002, "8.991"),
          read: errorOf("gated"),
        },
      ],
      chart: { id: "nis", methods: ["gated"] },
    },
    {
      id: "basic",
      heading: "Without the gate: closer, but not settled",
      text:
        "The basic EKF is this filter without the gate. It takes every good fix and moves back toward the truth, but neither stayed within 1 m for 2 s.",
      facts: [cite(M2, NEITHER, "neither"), cite(M2, SETTLE_RULE, "1"), cite(M2, SETTLE_RULE, "2")],
      fromS: 45,
      toS: 60,
      speed: 2,
      focus: { x: 66, y: 24, radiusM: 18 },
      paths: ["truth", "ekf", "gated"],
      followed: "ekf",
      figures: [
        {
          label: "Position error, basic EKF",
          unit: "m",
          atS: 60,
          follows: true,
          published: cite(M2, ROW_70002, "1.779"),
          read: errorOf("ekf"),
        },
        {
          label: "Position error, gated EKF",
          unit: "m",
          atS: 60,
          follows: true,
          published: cite(M2, ROW_70002, "8.991"),
          read: errorOf("gated"),
        },
      ],
      chart: { id: "error", methods: ["ekf", "gated"] },
    },
    {
      id: "limits",
      heading: "What this does not prove",
      text:
        "Three seeds, one simulated track, one tuning. It does not prove that recovery is impossible, or that the gate should be removed: with GPS spikes it cut the error.",
      facts: [
        cite(M2, "M2 stops here. Three seeds, one trajectory, constant gyro bias, and ideal wheel", "Three"),
        cite(M2, "horizon**, not proof that recovery can never happen.", "not"),
        cite(M2, "The gate reduced RMSE for all three seeds in the spike and sustained-offset", "spike"),
      ],
      fromS: 60,
      toS: 60,
      speed: 1,
      focus: { x: 42, y: 26, radiusM: 40 },
      paths: ["truth", "dr", "ekf", "gated"],
      figures: [],
      chart: null,
    },
  ],
};

// ------------------------------------------------------------------ side trip

export const SIDE_TRACK: TourTrack = {
  id: "side",
  name: "Seed 70001",
  seed: 70001,
  steps: [
    {
      id: "side-drift",
      heading: "Another seed drifts much further",
      text:
        "Same track and GPS faults, different sensor noise. After two seconds of GPS its bias estimate has the wrong sign.",
      facts: [],
      fromS: 2,
      toS: 39.99,
      speed: 8,
      focus: { x: 31, y: 26, radiusM: 32 },
      paths: ["truth", "gated"],
      figures: [
        {
          label: "Position error",
          unit: "m",
          atS: 39.99,
          follows: true,
          published: cite(M3, "position error is 23.0900 m and position NEES 47.669 despite P eigenvalues", "23.0900"),
          read: errorOf("gated"),
        },
        {
          label: "Estimated gyro bias at 1.99 s",
          unit: "rad/s",
          atS: 1.99,
          follows: false,
          published: cite(M2, "bias was -0.004381 rad/s versus simulated +0.015 rad/s; only two seconds of GPS", "-0.004381"),
          read: (result, timeS) => result.methods.gated.run.bias[sample(timeS)]!,
        },
      ],
      // Not the claimed 95%: that is the long side of the ellipse, and here the
      // truth is outside across the thin side, which the next step explains.
      chart: { id: "bias", methods: ["gated"] },
    },
    {
      id: "side-rejected",
      heading: "A huge ellipse, and still nothing passes",
      text:
        "The gate rejects every shifted fix, and the good one at 45 s too. The ellipse is long but thin, and the fix misses across the thin side.",
      facts: [cite(PROTOCOL, FAULTS, "45")],
      fromS: 39,
      toS: 45,
      speed: 1,
      focus: { x: 40, y: 38, radiusM: 24 },
      paths: ["truth", "gated"],
      figures: [
        {
          label: "NIS at 45 s",
          unit: "",
          atS: 45,
          follows: false,
          published: cite(M3, "75.04197 of NIS 75.48385; the broad direction contributes only 0.44188. Trace or", "75.48385"),
          read: gpsValue("nis"),
        },
        {
          label: "Of that, from the thin side",
          unit: "",
          atS: 45,
          follows: false,
          published: cite(M3, "75.04197 of NIS 75.48385; the broad direction contributes only 0.44188. Trace or", "75.04197"),
          read: (result, timeS) => nisParts(result, timeS)?.narrow ?? null,
        },
      ],
      chart: { id: "nis", methods: ["gated"] },
    },
    {
      id: "side-end",
      heading: "The same lockout by a different route",
      text:
        "No shifted fix got in, yet good GPS stayed out too. In one M3 study case, three of ten gated runs did not settle even with no shift.",
      facts: [cite(M3, "| Weak-start clean return | 3.475 [2.066,5.600] | 3.786 [2.061,17.068] | 10 / 7 |", "7")],
      fromS: 45,
      toS: 60,
      speed: 2,
      focus: { x: 54, y: 42, radiusM: 32 },
      paths: ["truth", "ekf", "gated"],
      figures: [
        {
          label: "Position error, gated EKF",
          unit: "m",
          atS: 60,
          follows: true,
          published: cite(M2, ROW_70001, "48.044"),
          read: errorOf("gated"),
        },
        {
          label: "Position error, basic EKF",
          unit: "m",
          atS: 60,
          follows: true,
          published: cite(M2, ROW_70001, "3.328"),
          read: errorOf("ekf"),
        },
      ],
      chart: { id: "error", methods: ["ekf", "gated"] },
    },
  ],
};

export const TRACKS: Record<TourTrack["id"], TourTrack> = { main: MAIN_TRACK, side: SIDE_TRACK };

