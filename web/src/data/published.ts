/**
 * Every published number the site quotes, with the report it came from.
 *
 * `quote` is an exact piece of that report on one line, and `text` is the
 * number as printed there. tests/unit/published.test.ts opens the reports and
 * fails if a quote has gone, if the number is not in it, or if a table below
 * no longer matches the table in the report, cell by cell.
 *
 * Nothing here is computed, rounded or converted. Lengths are meters.
 */

export type DocName =
  | "model.md"
  | "m2_results.md"
  | "m2_protocol.md"
  | "m3_results.md"
  | "m3_protocol.md"
  | "long_outage_results.md"
  | "conditional_reference_results.md"
  | "position_moment_repaired_results.md"
  | "prediction_closure.md"
  | "trajectory_mixture_results.md"
  | "observed_trajectory_results.md"
  | "validation.md";

export interface Published {
  value: number;
  doc: DocName;
  /** Exact substring of the report that contains the number. */
  quote: string;
  /** The number as the report prints it, such as "22.000" or ".163". */
  text: string;
}

export interface PublishedRange {
  median: Published;
  low: Published;
  high: Published;
}

/** A count out of a total, such as 26 of 75. */
export interface PublishedCount {
  count: Published;
  total: Published;
}

export const docUrl = (doc: DocName) => `https://github.com/rzcheng/Navtrace/blob/main/docs/${doc}`;

/** The number for display: as printed, with a leading zero if it lacks one. */
export const shown = (n: Published) => (n.text.startsWith(".") ? `0${n.text}` : n.text);

const cite = (doc: DocName, quote: string, text: string): Published => ({ value: Number(text), doc, quote, text });

const range = (doc: DocName, quote: string, median: string, low: string, high: string): PublishedRange => ({
  median: cite(doc, quote, median),
  low: cite(doc, quote, low),
  high: cite(doc, quote, high),
});

const count = (doc: DocName, quote: string, n: string, total: string): PublishedCount => ({
  count: cite(doc, quote, n),
  total: cite(doc, quote, total),
});

// ----------------------------------------------------------- M2 fault study

const M2: DocName = "m2_results.md";

/** When GPS is off or shifted during the 60 s run, for the drawing beside each case. */
export interface FaultPattern {
  gps: readonly { kind: "off" | "shifted"; fromS: number; toS: number }[];
  /** When the robot stands still, in the weak-start conditions. */
  stillS?: readonly [from: number, to: number];
}

const off = (fromS: number, toS: number) => ({ kind: "off", fromS, toS }) as const;
const shifted = (fromS: number, toS: number) => ({ kind: "shifted", fromS, toS }) as const;

export interface M2Row {
  id: "nominal" | "dropout" | "spikes" | "offset" | "dropout_offset";
  label: string;
  /** What the case does to GPS, from the table in m2_protocol.md. */
  about: string;
  pattern: FaultPattern;
  dr: PublishedRange;
  ekf: PublishedRange;
  gated: PublishedRange;
}

const m2Row = (
  id: M2Row["id"],
  label: string,
  about: string,
  pattern: FaultPattern,
  quote: string,
  ekf: [string, string, string],
  gated: [string, string, string],
): M2Row => ({
  id,
  label,
  about,
  pattern,
  dr: range(M2, quote, "15.818", "15.663", "15.871"),
  ekf: range(M2, quote, ...ekf),
  gated: range(M2, quote, ...gated),
});

/** Whole-run position RMSE, median [minimum, maximum] over the three seeds. */
export const M2_RMSE: readonly M2Row[] = [
  m2Row(
    "nominal",
    "Nominal",
    "GPS works throughout.",
    { gps: [] },
    "| Nominal | 15.818 [15.663, 15.871] | 0.190 [0.159, 0.201] | 0.196 [0.160, 0.200] |",
    ["0.190", "0.159", "0.201"],
    ["0.196", "0.160", "0.200"],
  ),
  m2Row(
    "dropout",
    "Dropout",
    "No GPS from 20 to 40 s.",
    { gps: [off(20, 40)] },
    "| Dropout [20,40) s | 15.818 [15.663, 15.871] | 0.378 [0.343, 0.789] | 0.378 [0.272, 0.789] |",
    ["0.378", "0.343", "0.789"],
    ["0.378", "0.272", "0.789"],
  ),
  m2Row(
    "spikes",
    "Isolated spikes",
    "Three single fixes are far off.",
    { gps: [shifted(12, 12.2), shifted(28, 28.2), shifted(44, 44.2)] },
    "| Isolated spikes | 15.818 [15.663, 15.871] | 0.354 [0.346, 0.396] | 0.201 [0.161, 0.205] |",
    ["0.354", "0.346", "0.396"],
    ["0.201", "0.161", "0.205"],
  ),
  m2Row(
    "offset",
    "Sustained offset",
    "Every fix from 20 to 40 s is shifted by the same amount.",
    { gps: [shifted(20, 40)] },
    "| Sustained offset | 15.818 [15.663, 15.871] | 5.697 [5.658, 5.788] | 0.378 [0.272, 0.789] |",
    ["5.697", "5.658", "5.788"],
    ["0.378", "0.272", "0.789"],
  ),
  m2Row(
    "dropout_offset",
    "Early dropout, offset return",
    "No GPS from 2 to 40 s, shifted fixes to 45 s, then good GPS.",
    { gps: [off(2, 40), shifted(40, 45)] },
    "| Early dropout + offset return | 15.818 [15.663, 15.871] | 5.964 [4.508, 8.957] | 6.775 [5.821, 22.000] |",
    ["5.964", "4.508", "8.957"],
    ["6.775", "5.821", "22.000"],
  ),
];

export interface GateRow {
  label: string;
  /** Null when the case injects no faults. */
  injected: PublishedCount | null;
  clean: PublishedCount;
}

/** GPS fixes the gate rejected, pooled over the three seeds. */
export const M2_GATE: readonly GateRow[] = [
  {
    label: "Nominal",
    injected: null,
    clean: count(M2, "| Nominal | Not applicable (0 injected) | 7 / 903 |", "7", "903"),
  },
  {
    label: "Dropout",
    injected: null,
    clean: count(M2, "| Dropout | Not applicable (0 injected) | 4 / 603 |", "4", "603"),
  },
  {
    label: "Isolated spikes",
    injected: count(M2, "| Spikes | 9 / 9 | 7 / 894 |", "9", "9"),
    clean: count(M2, "| Spikes | 9 / 9 | 7 / 894 |", "7", "894"),
  },
  {
    label: "Sustained offset",
    injected: count(M2, "| Sustained offset | 300 / 300 | 4 / 603 |", "300", "300"),
    clean: count(M2, "| Sustained offset | 300 / 300 | 4 / 603 |", "4", "603"),
  },
  {
    label: "Early dropout, offset return",
    injected: count(M2, "| Early dropout + offset return | 26 / 75 | 228 / 258 |", "26", "75"),
    clean: count(M2, "| Early dropout + offset return | 26 / 75 | 228 / 258 |", "228", "258"),
  },
];

export interface FailureRow {
  seed: Published;
  offsetAccepted: Published;
  nisAtReturn: Published;
  gatedFinal: Published;
  ekfFinal: Published;
}

const failure = (quote: string, seed: string, accepted: string, nis: string, gated: string, ekf: string): FailureRow => ({
  seed: cite(M2, quote, seed),
  offsetAccepted: cite(M2, quote, accepted),
  nisAtReturn: cite(M2, quote, nis),
  gatedFinal: cite(M2, quote, gated),
  ekfFinal: cite(M2, quote, ekf),
});

/** Early dropout with offset return, one row per seed. */
export const M2_FAILURE: readonly FailureRow[] = [
  failure("| 70001 | 0 | 75.484 | 48.044 | 3.328 |", "70001", "0", "75.484", "48.044", "3.328"),
  failure("| 70002 | 25 | 169.026 | 8.991 | 1.779 |", "70002", "25", "169.026", "8.991", "1.779"),
  failure("| 70003 | 24 | 128.648 | 6.984 | 2.221 |", "70003", "24", "128.648", "6.984", "2.221"),
];

/** How far faulty fixes are moved, (x, y) in meters, as the protocol prints it. */
export const SHIFTS = {
  offset: { doc: "m2_protocol.md", quote: "| Sustained offset | Add (6,-4) m to GPS in [20,40) s | 40 s |", points: ["(6,-4)"] },
  spikes: {
    doc: "m2_protocol.md",
    quote: "| Spikes | At 12, 28, 44 s add (12,-8), (-10,12), (15,5) m respectively | 12.2, 28.2, 44.2 s |",
    points: ["(12,-8)", "(-10,12)", "(15,5)"],
  },
  // The stress study uses the same offset.
  stress: { doc: "m3_protocol.md", quote: "or +(6,-4) m GPS return during [22,27); later dropout [20,40) with clean or", points: ["(6,-4)"] },
} as const satisfies Record<string, { doc: DocName; quote: string; points: readonly string[] }>;

const REJECTED_ALL = "In early dropout, all three gated runs rejected all 76 clean fixes from 45–60 s.";

export const M2_FACTS = {
  replays: cite(M2, "The study executed **45 C++ replays**, covering five cases, three methods,", "45"),
  settleLimitM: cite(M2, "Position settling is error <=1 m for a full 2 s on the 100 Hz grid, measured", "1"),
  settleDwellS: cite(M2, "Position settling is error <=1 m for a full 2 s on the 100 Hz grid, measured", "2"),
  cleanRejected: cite(M2, REJECTED_ALL, "76"),
  cleanFromS: cite(M2, REJECTED_ALL, "45"),
  cleanToS: cite(M2, REJECTED_ALL, "60"),
  offsetFixes: cite(M2, "| Seed | Offset fixes accepted / 25 | NIS at first clean fix, 45 s |", "25"),
  threshold: cite(M2, "The threshold remained 9.21034.", "9.21034"),
} as const;

// ---------------------------------------------------------- M3 stress study

const M3: DocName = "m3_results.md";

export interface M3Row {
  label: string;
  about: string;
  pattern: FaultPattern;
  ekf: PublishedRange;
  gated: PublishedRange;
  /** Runs out of ten that settled. Null for nominal, which has no return. */
  settled: { ekf: Published; gated: Published } | null;
}

const m3Row = (
  label: string,
  about: string,
  pattern: FaultPattern,
  quote: string,
  ekf: [string, string, string],
  gated: [string, string, string],
  settled: [string, string] | null,
): M3Row => ({
  label,
  about,
  pattern,
  ekf: range(M3, quote, ...ekf),
  gated: range(M3, quote, ...gated),
  settled: settled && { ekf: cite(M3, quote, settled[0]), gated: cite(M3, quote, settled[1]) },
});

/** Whole-run position RMSE, median [minimum, maximum] over ten seeds. */
export const M3_STRESS: readonly M3Row[] = [
  m3Row(
    "Nominal",
    "GPS works throughout.",
    { gps: [] },
    "| Nominal | .163 [.135,.198] | .155 [.135,.197] | Not applicable |",
    [".163", ".135", ".198"],
    [".155", ".135", ".197"],
    null,
  ),
  m3Row(
    "Early clean return",
    "No GPS from 2 to 22 s, then good GPS.",
    { gps: [off(2, 22)] },
    "| Early clean return | 1.128 [.283,2.549] | 1.128 [.281,2.550] | 10 / 10 |",
    ["1.128", ".283", "2.549"],
    ["1.128", ".281", "2.550"],
    ["10", "10"],
  ),
  m3Row(
    "Early offset return",
    "No GPS from 2 to 22 s, then shifted fixes to 27 s.",
    { gps: [off(2, 22), shifted(22, 27)] },
    "| Early offset return | 3.097 [2.831,3.779] | 16.921 [11.053,20.285] | 10 / 0 |",
    ["3.097", "2.831", "3.779"],
    ["16.921", "11.053", "20.285"],
    ["10", "0"],
  ),
  m3Row(
    "Later clean return",
    "No GPS from 20 to 40 s, then good GPS.",
    { gps: [off(20, 40)] },
    "| Later clean return | .321 [.158,1.171] | .335 [.159,.937] | 10 / 10 |",
    [".321", ".158", "1.171"],
    [".335", ".159", ".937"],
    ["10", "10"],
  ),
  m3Row(
    "Later offset return",
    "No GPS from 20 to 40 s, then shifted fixes to 45 s.",
    { gps: [off(20, 40), shifted(40, 45)] },
    "| Later offset return | 2.785 [2.688,3.088] | .442 [.150,1.341] | 0 / 10 |",
    ["2.785", "2.688", "3.088"],
    [".442", ".150", "1.341"],
    ["0", "10"],
  ),
  m3Row(
    "Weak-start clean return",
    "The robot moves for 0.2 s, then stands still until 20 s. No GPS from 20 to 40 s, then good GPS.",
    { gps: [off(20, 40)], stillS: [0.2, 20] },
    "| Weak-start clean return | 3.475 [2.066,5.600] | 3.786 [2.061,17.068] | 10 / 7 |",
    ["3.475", "2.066", "5.600"],
    ["3.786", "2.061", "17.068"],
    ["10", "7"],
  ),
  m3Row(
    "Weak-start offset return",
    "The robot moves for 0.2 s, then stands still until 20 s. No GPS from 20 to 40 s, then shifted fixes to 45 s.",
    { gps: [off(20, 40), shifted(40, 45)], stillS: [0.2, 20] },
    "| Weak-start offset return | 4.171 [3.031,6.075] | 5.520 [2.971,11.056] | 0 / 3 |",
    ["4.171", "3.031", "6.075"],
    ["5.520", "2.971", "11.056"],
    ["0", "3"],
  ),
];

const M3_PAIRED = "Gated RMSE is worse in 10/10 early-offset runs, better in 10/10 later-offset";

export const M3_FACTS = {
  runsPerCondition: cite(M3, "140 stress runs (10 independent seeds × 7 paired conditions × 2 original EKFs)", "10"),
  stressRuns: cite(M3, "140 stress runs (10 independent seeds × 7 paired conditions × 2 original EKFs)", "140"),
  pairedRuns: cite(M3, M3_PAIRED, "10"),
  weakStartWorse: cite(M3, "runs, and worse in 9/10 for each weak-start case. It is worse in 4/10 nominal,", "9"),
  notDurableLimitM: cite(M3, "**Eight runs meet the dwell but finish above 1 m:** weak-clean basic seeds", "1"),
} as const;

// -------------------------------------------------------------- long outage

const LONG: DocName = "long_outage_results.md";

export interface NeesPoint {
  timeS: Published;
  /** "both" is the shared time before GPS is removed. */
  case: "both" | "dropout" | "nominal";
  /** Same-time state before or after the GPS update at that time. */
  phase: "before GPS" | "after GPS";
  positionNees: Published;
  inside: PublishedCount;
}

const nees = (
  quote: string,
  timeS: string,
  kind: NeesPoint["case"],
  phase: NeesPoint["phase"],
  positionNees: string,
  inside: string,
): NeesPoint => ({
  timeS: cite(LONG, quote, timeS),
  case: kind,
  phase,
  positionNees: cite(LONG, quote, positionNees),
  inside: count(LONG, quote, inside, "30"),
});

/** Basic EKF, mean over 30 seeds at fixed times. */
export const LONG_NEES: readonly NeesPoint[] = [
  nees("| Both, post-event | 1.99 | 1.917 | 5.988 | 28/30 |", "1.99", "both", "after GPS", "1.917", "28"),
  nees("| Dropout, post-event | 10 | 1.843 | 7.121 | 28/30 |", "10", "dropout", "after GPS", "1.843", "28"),
  nees("| Dropout, post-event | 15 | 8.111 | 17.636 | 23/30 |", "15", "dropout", "after GPS", "8.111", "23"),
  nees("| Dropout, pre-GPS | 22 | 23.176 | 82.209 | 19/30 |", "22", "dropout", "before GPS", "23.176", "19"),
  nees("| Nominal, pre-GPS | 22 | 1.847 | 6.035 | 29/30 |", "22", "nominal", "before GPS", "1.847", "29"),
  nees("| Dropout, post-event | 22 | 19.062 | 78.095 | 19/30 |", "22", "dropout", "after GPS", "19.062", "19"),
  nees("| Dropout, post-event | 32 | 11.799 | 32.538 | 20/30 |", "32", "dropout", "after GPS", "11.799", "20"),
];

const LONG_BASIC = "| Dropout | Basic | 0.240–7.735 | 1.594 | 1830 / 0 | 30/30 | 30/30 |";
const LONG_GATED = "| Dropout | Gated | 0.240–10.482 | 26.544 | 1607 / 223 | 23/30 | 26/30 |";
const NEES_BAND = "For 30 runs the nominal Gaussian 95% mean-NEES reference is [1.3494,2.7766]";
const NEES_ON_AT = "The nominal basic position ensemble slightly exceeds the reference at 15 s";
const NEES_ON = "(2.949); its other fixed-time comparisons, including the separate pre-GPS";

export const LONG_FACTS = {
  replays: cite(LONG, "120 planned C++ replays completed: 30 seeds (83001–83030), paired nominal and", "120"),
  seeds: cite(LONG, "120 planned C++ replays completed: 30 seeds (83001–83030), paired nominal and", "30"),
  outageS: cite(LONG, "a 20-second clean GPS outage, even with matched prior and noise.", "20"),
  outageFromS: cite(LONG, "[2,22) s, clean return at 22 s, and ten seconds of follow-up. Truth uses independent", "2"),
  outageToS: cite(LONG, "[2,22) s, clean return at 22 s, and ten seconds of follow-up. Truth uses independent", "22"),
  ellipseLevel: cite(LONG, "| Position mean NEES | Full mean NEES | Inside own nominal 95% position ellipse |", "95"),
  neesLevel: cite(LONG, NEES_BAND, "95"),
  neesLow: cite(LONG, NEES_BAND, "1.3494"),
  neesHigh: cite(LONG, NEES_BAND, "2.7766"),
  neesOnAtS: cite(LONG, NEES_ON_AT, "15"),
  neesOn: cite(LONG, NEES_ON, "2.949"),
  settledEkf: count(LONG, LONG_BASIC, "30", "30"),
  settledGated: count(LONG, LONG_GATED, "26", "30"),
  finalMaxEkf: cite(LONG, LONG_BASIC, "1.594"),
  finalMaxGated: cite(LONG, LONG_GATED, "26.544"),
  cleanRejected: cite(LONG, "83029 rejected all 51 fixes from 22–32 s; their final errors were 9.411, 26.544,", "51"),
} as const;

// ---------------------------------------------------- follow-up diagnostics

const COND: DocName = "conditional_reference_results.md";
const MOMENT: DocName = "position_moment_repaired_results.md";
const MOMENT_MASS = "contains only 22.37% of the reference samples, down from the baseline's 45.85%.";

export const FOLLOW_UP = {
  ellipseLevel: cite(COND, "Mahalanobis threshold 5.99146 (nominal 95% under a 2D Gaussian). Its sample mass", "95"),
  massAccepted: cite(
    COND,
    "| 83001 | 22, pre-GPS | (5.5492, 4.8648) | (5.5710, 4.6000) | **0.2657** | **84.92%** |",
    "84.92",
  ),
  massLockout: cite(
    COND,
    "| 83021 | 22, pre-GPS | (23.4933, -2.1712) | (22.4265, -1.9193) | **1.0961** | **45.85%** |",
    "45.85",
  ),
  candidateMass: cite(MOMENT, MOMENT_MASS, "22.37"),
  baselineMass: cite(MOMENT, MOMENT_MASS, "45.85"),
  closureLoss: cite("prediction_closure.md", "remain correct within the frozen bounds. At N=8 this is an 87.5%", "87.5"),
  closureSteps: cite("prediction_closure.md", "remain correct within the frozen bounds. At N=8 this is an 87.5%", "8"),
} as const;

/** Statements repeated from the reports in words. The test checks these too. */
export const STATEMENTS = {
  // Timing of each case, repeated in the `about` and `pattern` lines above. SHIFTS quotes the rest.
  m2Dropout: { doc: "m2_protocol.md", quote: "| Dropout | Remove GPS in [20,40) s | 40 s |" },
  m2Early: { doc: "m2_protocol.md", quote: "Remove GPS in [2,40) s, then add (6,-4) m in [40,45) s | 45 s |" },
  m3Early: { doc: "m3_protocol.md", quote: "- Original analytical trajectory: nominal; early dropout [2,22) s with clean" },
  m3LaterOffset: { doc: "m3_protocol.md", quote: "offset return during [40,45). Both outages last 20 s. Return motion phase" },
  m3WeakStartMoves: { doc: "m3_protocol.md", quote: "- New weak-start family: same first 0.2 s and initial truth as original, then" },
  m3WeakStart: { doc: "m3_protocol.md", quote: "stationary through 20 s; from 20 s onward use original speed/rate commands," },
  gateHelps: { doc: M2, quote: "The gate reduced RMSE for all three seeds in the spike and sustained-offset" },
  gateHurts: { doc: M2, quote: "cases, but worsened it for all three seeds in the early-dropout/offset-return" },
  notConfidence: { doc: M2, quote: "These ranges are observed spread, not confidence intervals." },
  neitherSettled: { doc: M2, quote: "- Early dropout + offset return: neither EKF met the criterion during the" },
  notDetection: { doc: M2, quote: "these particular injected faults, not a general detection-rate claim." },
  notForever: { doc: M2, quote: "horizon**, not proof that recovery can never happen." },
  limitedEvidence: { doc: M2, quote: "M2 stops here. Three seeds, one trajectory, constant gyro bias, and ideal wheel" },
  noNewMethod: { doc: M3, quote: "There is no new method to promote or recommend as default." },
  worseEarly: { doc: M3, quote: M3_PAIRED },
  offlineSynthetic: { doc: M3, quote: "offline synthetic experiment, with no real-world validation or safety claim." },
  neesApproximate: { doc: LONG, quote: "for 2D position, [4.8247,7.3015] for all six states. These are approximate" },
  noFaultInLong: { doc: LONG, quote: "All GPS here is clean, with Gaussian measurement noise; rejection counts are" },
  notDurable: { doc: LONG, quote: "1.282 m). Thus even the basic method's 30/30 settling result is not durable recovery." },
  notCoverage: { doc: COND, quote: "is a conditional-distribution diagnostic, not frequentist coverage across" },
  sharedStart: { doc: COND, quote: "Gaussian is an assumption shared with the EKF, not a verified true posterior." },
  candidateStopped: { doc: MOMENT, quote: "The recommendation is **not to advance this unchanged candidate to a navigation" },
  errorShareUnknown: { doc: "prediction_closure.md", quote: "does not attempt to assign a fraction of the recorded 83021 error to it." },
  mixtureNoGo: { doc: "trajectory_mixture_results.md", quote: "finished on 2026-10-18 with a **no-go** decision." },
  observedDefer: { doc: "observed_trajectory_results.md", quote: "finished on 2026-10-18 with a **defer** decision." },
} as const satisfies Record<string, { doc: DocName; quote: string }>;
