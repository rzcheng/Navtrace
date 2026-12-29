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
import { gpsReturn, nearestDecisionIndex, positionSettling } from "../metrics/metrics.ts";
import type { DocName } from "./published.ts";

export const TOUR_PRESET = "dropout_offset";

/** GPS is good again from here on, in both recordings. */
export const RETURN_S = 45;
/** The settling rule of m2_protocol.md: error within 1 m for a full 2 s. */
const SETTLING = { limitM: 1, dwellUs: 2_000_000 };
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
  /** Says what the figures measure, where the label alone is not enough. */
  note?: string;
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

/** Largest variance of the filter's own position estimate, m^2. */
function widestVariance(result: RunResult, timeS: number): number | null {
  const { run } = result.methods.gated;
  const [a, b, c] = [covAt(run, timeS, 0, 0), covAt(run, timeS, 0, 1), covAt(run, timeS, 1, 1)];
  return a === null || b === null || c === null ? null : eigenvalues(a, b, c)[1];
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
const spread = (which: 0 | 1) => (result: RunResult, timeS: number) => {
  const i = decisionAt(result, timeS);
  if (i < 0) return null;
  const { gps } = result.methods.gated.run;
  return eigenvalues(gps.s00[i]!, gps.s01[i]!, gps.s11[i]!)[which];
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

/** Which of the two EKFs met the settling rule after 45 s. */
function settled(result: RunResult): string {
  const met = (["ekf", "gated"] as const).filter((id) => {
    const { status } = positionSettling(
      result.methods[id].series.positionErrorM,
      RETURN_WINDOW,
      SETTLING.limitM,
      SETTLING.dwellUs,
    );
    return status === "recovered" || status === "within_limit_at_return";
  });
  return met.length === 0 ? "neither" : met.length === 2 ? "both" : met[0] === "ekf" ? "basic only" : "gated only";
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
  label: "Limit of the gate",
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
        "The magenta robot is where the gated EKF thinks it is. An EKF (extended Kalman filter) blends the sensors into one estimate, and the gate is a check that throws away GPS fixes that look too unlikely. " +
        "GPS gives a position five times a second, and the filter combines it with wheel speed and a gyro that measures turning. After 2 s GPS stops. " +
        "The position is known by then, but the heading and the gyro\u2019s bias, a small constant error in its reading, are still uncertain. " +
        "The bias uncertainty was set to 0.03 rad/s at the start and has barely moved.",
      facts: [
        cite(PROTOCOL, FAULTS, "2"),
        cite("model.md", "standard deviations for speed, omega, bias are 0.5 m/s, 0.1 rad/s, 0.03 rad/s.", "0.03"),
      ],
      fromS: 0,
      toS: 1.99,
      speed: 0.5,
      focus: { x: 2, y: 0, radiusM: 5.5 },
      paths: ["truth", "gated"],
      figures: [
        {
          label: "Gyro bias uncertainty",
          unit: "rad/s",
          atS: 1.99,
          follows: true,
          published: cite(M3, "and bias std .02850 rad/s. Yaw errors/stds are .08058/.09128 and \u2212.02349/.09119", ".02850"),
          read: stdAt(BIAS),
        },
        {
          label: "Heading uncertainty",
          unit: "rad",
          atS: 1.99,
          follows: true,
          published: cite(M3, "and bias std .02850 rad/s. Yaw errors/stds are .08058/.09128 and \u2212.02349/.09119", ".09119"),
          read: stdAt(YAW),
        },
      ],
      note: "Uncertainty here is one standard deviation, as the filter reports it.",
      chart: { id: "uncertainty", methods: ["gated"] },
    },
    {
      id: "drift",
      heading: "Turning and gyro bias look the same",
      text:
        "The gyro reports the turn rate plus its own bias, added together. Without GPS the filter cannot separate the two: it knows the sum well and each part poorly. " +
        "That is what a correlation near \u22121 means. " +
        "So the heading becomes less certain every second.",
      facts: [],
      fromS: 1.99,
      toS: 20,
      speed: 4,
      focus: { x: 15, y: 4, radiusM: 16 },
      paths: ["truth", "gated"],
      figures: [
        {
          label: "Correlation at 1.99 s",
          unit: "",
          atS: 1.99,
          follows: false,
          published: cite(M3, "At 1.99 s in consumed seeds 70001/70002, rate/bias correlation is about \u2212.97377", "\u2212.97377"),
          read: correlation,
        },
        {
          label: "Heading uncertainty",
          unit: "rad",
          atS: 20,
          follows: true,
          digits: 3,
          read: stdAt(YAW),
        },
      ],
      note: "Uncertainty here is one standard deviation, as the filter reports it.",
      chart: { id: "uncertainty", methods: ["gated"] },
    },
    {
      id: "ellipse",
      heading: "The uncertainty grows long and thin",
      text:
        "The ellipse is the filter\u2019s own claim: if its model is right, the true position is inside it 95% of the time. " +
        "An uncertain heading swings the estimate sideways, so the ellipse stretches that way. " +
        "Distance comes from the wheels and is better known, so the other way stays narrow.",
      facts: [cite(M3, "| Time s | Mean full NEES, d=6 | Mean marginal position NEES, d=2 | Nominal 95% position ellipse coverage |", "95")],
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
        { label: "Position error", unit: "m", atS: 39.99, follows: true, digits: 1, read: errorOf("gated") },
      ],
      chart: { id: "uncertainty", methods: ["gated"] },
    },
    {
      id: "accepted",
      heading: "The first fix back is wrong, and it passes",
      text:
        "At 40 s GPS returns, shifted by (6,\u00a0\u22124)\u00a0m in the simulator. The filter is not told. " +
        "The gate scores each fix with NIS: its squared distance from the prediction, relative to the spread the filter expects. " +
        "That spread is now so wide along one axis that a distant fix scores low and gets in. " +
        "A fix that scores above the limit is thrown away.",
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
        {
          label: "Spread, narrow axis",
          unit: "m\u00b2",
          atS: 40,
          follows: false,
          published: cite(M3, FIRST_SHIFTED, "1.20151"),
          read: spread(0),
        },
        {
          label: "Spread, wide axis",
          unit: "m\u00b2",
          atS: 40,
          follows: false,
          published: cite(M3, FIRST_SHIFTED, "969.36754"),
          read: spread(1),
        },
      ],
      note:
        "If the filter\u2019s model and uncertainty were right, 99 in 100 good fixes would score below the limit. That is a design value, not a measured rate. " +
        "Spread is the variance the filter expects of a fix around its prediction (the matrix S).",
      chart: { id: "nis", methods: ["gated"] },
    },
    {
      id: "confident",
      heading: "Now it is confident in the wrong place",
      text:
        "The shifted fixes agree with each other, so the filter accepts them all, and each one shrinks the ellipse around a displaced position. " +
        "The fix at 40 s did improve the heading and bias estimates. " +
        "But the filter now claims to know its position closely, and that claim is wrong.",
      facts: [cite(M3, "| 40 s, first offset fix |", "40")],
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
          label: "Largest position variance",
          unit: "m\u00b2",
          atS: 44.8,
          follows: true,
          published: cite(M3, "P eigenvalues are 0.01205/0.01830 m\u00b2, and position NEES is 3380.63. The following", "0.01830"),
          read: widestVariance,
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
        "At 45 s the shift ends and the fix is good again, with only its usual noise. " +
        "The filter now expects a small spread in every direction, so a fix several meters away scores very high. " +
        "The gate only measures disagreement. It cannot tell whether the fix or the filter is wrong.",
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
        {
          label: "Spread, narrow axis",
          unit: "m\u00b2",
          atS: 45,
          follows: false,
          published: cite(M3, FIRST_GOOD, "0.372240"),
          read: spread(0),
        },
        {
          label: "Spread, wide axis",
          unit: "m\u00b2",
          atS: 45,
          follows: false,
          published: cite(M3, FIRST_GOOD, "0.379092"),
          read: spread(1),
        },
      ],
      note: "Spread is the variance the filter expects of a fix around its prediction (the matrix S).",
      chart: { id: "nis", methods: ["gated"] },
    },
    {
      id: "lockout",
      heading: "Every good fix after that is rejected too",
      text:
        "A rejected fix changes nothing, so the next prediction starts from the same wrong place and the next fix fails too. " +
        "All 76 good fixes from 45 to 60 s are rejected. " +
        "The filter keeps driving on wheel speed and gyro alone, beside the true path and slowly further from it.",
      facts: [cite(M2, ALL_REJECTED, "76"), cite(M2, ALL_REJECTED, "45"), cite(M2, ALL_REJECTED, "60")],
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
        "The basic EKF is the same filter with the gate switched off. On the same recording it accepts every good fix and is pulled back toward the true path. " +
        "The study called a run settled if its error stayed within 1 m for a full 2 s. In the 15 s after good GPS returned, neither filter managed that.",
      facts: [
        cite(M2, SETTLE_RULE, "1"),
        cite(M2, SETTLE_RULE, "2"),
        cite(M2, "15 s clean-return follow-up on any seed. This is **not observed within the", "15"),
      ],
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
        {
          label: "Filters that settled by 60 s",
          unit: "",
          atS: 60,
          follows: false,
          published: cite(M2, NEITHER, "neither"),
          read: settled,
        },
      ],
      chart: { id: "error", methods: ["ekf", "gated"] },
    },
    {
      id: "limits",
      heading: "What this does and does not show",
      text:
        "This is a small study: three seeds, one simulated track, one filter tuning. All three gated runs ended in the same lockout, but they did not get there the same way. " +
        "It does not show that the gate should be turned off. With isolated spikes and with a sustained offset, the gate lowered the error for all three seeds. " +
        "The M3 study looked closer and stopped without choosing a recovery method, because nothing the filter receives says which position to trust.",
      facts: [
        cite(M2, "M2 stops here. Three seeds, one trajectory, constant gyro bias, and ideal wheel", "Three"),
        cite(M2, "The gate reduced RMSE for all three seeds in the spike and sustained-offset", "three"),
        cite(M3, "but a trustworthy absolute source is not identified by these inputs. Smooth,", "not"),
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
        "Seed 70001 has the same track and the same GPS faults. Only the random sensor noise differs. " +
        "After its two seconds of GPS the filter\u2019s bias estimate even has the wrong sign: the simulator used +0.015 rad/s. " +
        "By the end of the outage the estimate is far from the true path.",
      facts: [
        cite(M2, "bias was -0.004381 rad/s versus simulated +0.015 rad/s; only two seconds of GPS", "0.015"),
        cite(M2, "Seed 70001 had already drifted 23.09 m by 39.99 s. At 1.99 s its estimated", "70001"),
      ],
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
      chart: { id: "uncertainty", methods: ["gated"] },
    },
    {
      id: "side-rejected",
      heading: "A huge ellipse, and still nothing passes",
      text:
        "This time the gate rejects every shifted fix. At 45 s it rejects the good one as well. " +
        "The expected spread is enormous along one axis, but the fix misses across the narrow one, and nearly all of the score comes from there. " +
        "A large uncertainty in one direction does not make every fix plausible.",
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
          label: "From the narrow axis",
          unit: "",
          atS: 45,
          follows: false,
          published: cite(M3, "75.04197 of NIS 75.48385; the broad direction contributes only 0.44188. Trace or", "75.04197"),
          read: (result, timeS) => nisParts(result, timeS)?.narrow ?? null,
        },
        {
          label: "Spread, narrow axis",
          unit: "m\u00b2",
          atS: 45,
          follows: false,
          published: cite(M2, "anisotropic, with eigenvalues about (1.081, 1502.964) m\u00b2. Large variance in one", "1.081"),
          read: spread(0),
        },
        {
          label: "Spread, wide axis",
          unit: "m\u00b2",
          atS: 45,
          follows: false,
          published: cite(M2, "anisotropic, with eigenvalues about (1.081, 1502.964) m\u00b2. Large variance in one", "1502.964"),
          read: spread(1),
        },
      ],
      note: "Spread is the variance the filter expects of a fix around its prediction (the matrix S).",
      chart: { id: "nis", methods: ["gated"] },
    },
    {
      id: "side-end",
      heading: "The same lockout by a different route",
      text:
        "Here the gate kept every shifted fix out, and still never let good GPS back in. So accepting a bad fix is one route to this failure, not the only one. " +
        "In the M3 study, three of ten gated runs also failed to recover after an outage where GPS came back clean, with no shift. " +
        "The gated EKF ends this recording with the largest error of the three seeds.",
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
        {
          label: "Good fixes rejected",
          unit: "",
          atS: 60,
          follows: true,
          published: cite(M2, ALL_REJECTED, "76"),
          read: goodRejected,
        },
      ],
      chart: { id: "error", methods: ["ekf", "gated"] },
    },
  ],
};

export const TRACKS: Record<TourTrack["id"], TourTrack> = { main: MAIN_TRACK, side: SIDE_TRACK };

