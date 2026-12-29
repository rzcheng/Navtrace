/**
 * Shared data format for NavTrace Lab. Every module reads and writes these
 * shapes, so change this file only with a matching change everywhere.
 *
 * Units: meters, seconds, radians. Heading is counterclockwise from world +x.
 * Timestamps are integer microseconds stored in doubles (exact below 2^53).
 * Same-time sensor order is gyro, wheel, GPS.
 *
 * The estimator only ever receives a SensorLog plus the text of
 * scenarios/filter.conf. Truth, fault labels, the real gyro bias and the outage
 * schedule stay on the page side, exactly as in the Python tools.
 */

export type MethodId = "dr" | "ekf" | "gated";
export const METHODS: readonly MethodId[] = ["dr", "ekf", "gated"];
export type PathId = "truth" | MethodId;

/** Index of each state variable, matching navtrace::StateIndex. */
export const STATE = { PX: 0, PY: 1, YAW: 2, SPEED: 3, OMEGA: 4, BIAS: 5 } as const;
export const STATE_SIZE = 6;

// ---------------------------------------------------------------- scenario

/** Half-open interval [startUs, endUs) with no GPS at all. */
export interface Outage {
  startUs: number;
  endUs: number;
}

/** Half-open interval in which (dx, dy) meters is added to every GPS fix. */
export interface GpsOffset {
  startUs: number;
  endUs: number;
  dx: number;
  dy: number;
}

/**
 * One simulated recording. These are simulator settings, not filter tuning:
 * the filter always runs with the untouched scenarios/filter.conf. As in
 * tools/generate_scenario.py, each fix reports covariance std^2.
 */
export interface ScenarioSpec {
  seed: number;
  gpsNoiseStdM: number;
  wheelNoiseStdMps: number;
  gyroNoiseStdRadps: number;
  gyroBiasRadps: number;
  outages: Outage[];
  offsets: GpsOffset[];
}

export interface Preset {
  /** Scenario id from scenarios/gps_faults.json. */
  id: string;
  label: string;
  outages: Outage[];
  offsets: GpsOffset[];
  recoveryWindows: RecoveryWindow[];
}

export interface RecoveryWindow {
  id: string;
  referenceUs: number;
  observationEndUs: number;
}

// --------------------------------------------------------------- recording

export const SENSOR = { GYRO: 0, WHEEL: 1, GPS: 2 } as const;
export const DURATION_US = 60_000_000;
/** Evaluation grid: every 100 Hz gyro timestamp, 0 to 60 s inclusive. */
export const GRID_STEP_US = 10_000;
export const GRID_SIZE = DURATION_US / GRID_STEP_US + 1;

/** The seven input columns of sensors.csv, one entry per event. */
export interface SensorLog {
  count: number;
  tUs: Float64Array;
  kind: Uint8Array;
  z1: Float64Array;
  z2: Float64Array;
  r11: Float64Array;
  r12: Float64Array;
  r22: Float64Array;
}

/** Analytical truth on the evaluation grid (GRID_SIZE entries each). */
export interface Truth {
  tUs: Float64Array;
  px: Float64Array;
  py: Float64Array;
  yaw: Float64Array;
  speed: Float64Array;
  yawRate: Float64Array;
}

/** One GPS fix the simulator would have produced. Page side only. */
export interface GpsFix {
  tUs: number;
  x: number;
  y: number;
  /** "removed" fixes fall in an outage and never reach the filter. */
  kind: "clean" | "offset" | "removed";
}

export interface Recording {
  spec: ScenarioSpec;
  truth: Truth;
  sensors: SensorLog;
  /** All 301 nominal fixes in time order, including removed ones. */
  fixes: GpsFix[];
}

// ------------------------------------------------------------------ engine

export interface EngineInfo {
  /** "wasm" is the compiled C++ estimator running in this browser. */
  kind: "wasm";
  compiler: string;
  eigen: string;
  /** SHA-256 of each estimator source file that was compiled. */
  sources: Record<string, string>;
}

/** Every value the C++ replay produced, one row per sensor event. */
export interface RawReplay {
  method: MethodId;
  count: number;
  tUs: Float64Array;
  /** count * 6, row major. */
  state: Float64Array;
  /** count * 36, row major. Null for dead reckoning, which has none. */
  cov: Float64Array | null;
  gps: GpsDecisions;
  accepted: number;
  rejected: number;
  ignored: number;
}

export const GPS_STATUS = { IGNORED: 0, ACCEPTED: 1, REJECTED: 2 } as const;

/** One row per GPS fix that reached the filter. NaN where not applicable. */
export interface GpsDecisions {
  count: number;
  tUs: Float64Array;
  status: Uint8Array;
  zx: Float64Array;
  zy: Float64Array;
  /** Residual z - Hx in meters. */
  rx: Float64Array;
  ry: Float64Array;
  /** Innovation covariance S = H P H' + R, in m^2. */
  s00: Float64Array;
  s01: Float64Array;
  s11: Float64Array;
  /** Squared Mahalanobis distance, compared against threshold. */
  nis: Float64Array;
  threshold: Float64Array;
  /** count * 6 state just before and after the GPS decision. */
  pre: Float64Array;
  post: Float64Array;
  /** count * 36 covariance just before and after. */
  preCov: Float64Array;
  postCov: Float64Array;
  sinceAcceptedS: Float64Array;
  rejectionDurationS: Float64Array;
}

export interface Engine {
  info: EngineInfo;
  /** Throws an Error carrying the C++ reason if the replay is refused. */
  replay(method: MethodId, log: SensorLog, filterConf: string): RawReplay;
}

/** The replay sampled on the evaluation grid, after all same-time events. */
export interface MethodRun {
  method: MethodId;
  px: Float64Array;
  py: Float64Array;
  yaw: Float64Array;
  speed: Float64Array;
  omega: Float64Array;
  bias: Float64Array;
  /** GRID_SIZE * 36, row major. Null for dead reckoning. */
  cov: Float64Array | null;
  gps: GpsDecisions;
}

// ----------------------------------------------------------------- metrics

/** Per-grid-sample series the charts draw. */
export interface MethodSeries {
  positionErrorM: Float64Array;
  /** Wrapped to [-pi, pi), estimate minus truth. */
  headingErrorRad: Float64Array;
  /** Semi-axes of the filter's own nominal 95% position ellipse. Null for dr. */
  majorAxisM: Float64Array | null;
  minorAxisM: Float64Array | null;
}

export type SettlingStatus =
  | "within_limit_at_return"
  | "recovered"
  | "not_observed"
  | "insufficient_followup";

/** Same definitions as tools/evaluate.py and tools/fault_metrics.py. */
export interface MethodMetrics {
  positionRmseM: number;
  maxPositionErrorM: number;
  finalPositionErrorM: number;
  headingRmseRad: number;
  cleanAccepted: number;
  cleanRejected: number;
  faultAccepted: number;
  faultRejected: number;
  ignored: number;
}

export interface MethodResult {
  run: MethodRun;
  series: MethodSeries;
  metrics: MethodMetrics;
}

export interface RunResult {
  recording: Recording;
  methods: Record<MethodId, MethodResult>;
  computeMs: number;
}

// ---------------------------------------------------------------- app state

export type ViewId = "lab" | "compare" | "tour" | "learn" | "evidence";
export type CameraMode = "orbit" | "chase" | "top";

/** Asks the 3D stage to frame a spot on the ground. */
export interface StageFocus {
  x: number;
  y: number;
  radiusM: number;
}

export interface AppState {
  view: ViewId;
  phase: "loading" | "running" | "ready" | "error";
  error: string | null;
  spec: ScenarioSpec;
  result: RunResult | null;
  /** Playhead in seconds, 0 to 60. */
  timeS: number;
  playing: boolean;
  speed: number;
  visible: Record<PathId, boolean>;
  showEllipses: boolean;
  showGps: boolean;
  camera: CameraMode;
  /** Which estimate the chase camera and headline readouts follow. */
  followed: PathId;
  focus: StageFocus | null;
}
