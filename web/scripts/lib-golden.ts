/**
 * Loads the native reference data written by make-golden.py: Python-generated
 * recordings, the native binary's outputs and the Python metrics.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { GpsDecisions, MethodId, ScenarioSpec, SensorLog } from "../src/core/contract.ts";

export const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const GOLDEN = `${ROOT}web/tests/golden/`;
const BINARY = `${ROOT}build/navtrace_replay`;

/** Values per row of <method>-gps.bin. */
const GPS_WIDTH = 98;

export interface GoldenMetrics {
  position_rmse_m: number;
  maximum_position_error_m: number;
  final_position_error_m: number;
  heading_rmse_rad: number;
  clean_gps_accepted: number;
  clean_gps_rejected: number;
  fault_gps_accepted: number;
  fault_gps_rejected: number;
  clean_gps_ignored: number;
  fault_gps_ignored: number;
}

export interface GoldenEpisode {
  episode: string;
  reference_us: number;
  observation_end_us: number;
  settling_status: string;
  settling_start_delay_s: number | null;
  settling_confirmation_delay_s: number | null;
  followup_s: number;
  gps_return_status: string;
  first_clean_gps_accepted_delay_s: number | null;
  return_window_clean_gps_seen: number;
  return_window_clean_gps_rejected: number;
}

export interface GoldenCase {
  id: string;
  seed: number;
  scenario: string;
  consumed_m2_seed: boolean;
  spec: ScenarioSpec;
  events: number;
  gps_fixes: number;
  annotation: { corrupted_gps_timestamps_us: number[]; removed_gps_timestamps_us: number[] };
  methods: Record<
    MethodId,
    {
      counts: { accepted: number; rejected: number; ignored: number };
      metrics: GoldenMetrics;
      episodes: GoldenEpisode[];
    }
  >;
}

export interface GoldenIndex {
  binary_sha256: string;
  filter_sha256: string;
  build_info: string | null;
  columns: Record<"truth" | "sensors" | "state" | "cov" | "gps", string[]>;
  cases: GoldenCase[];
}

/** One native replay, in the same column layout the browser engine returns. */
export interface NativeReplay {
  state: Float64Array;
  cov: Float64Array | null;
  gps: GpsDecisions;
  counts: { accepted: number; rejected: number; ignored: number };
}

export function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function readIndex(): GoldenIndex | null {
  const path = `${GOLDEN}index.json`;
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as GoldenIndex) : null;
}

/** Reuses the saved data only if it came from the current binary and filter settings. */
export function loadGolden(fresh: boolean): GoldenIndex {
  const saved = fresh ? null : readIndex();
  if (
    saved &&
    existsSync(BINARY) &&
    saved.binary_sha256 === sha256(BINARY) &&
    saved.filter_sha256 === sha256(`${ROOT}scenarios/filter.conf`)
  ) {
    return saved;
  }
  console.log("Making native reference data with web/scripts/make-golden.py ...");
  const venv = `${ROOT}.venv/bin/python`;
  const run = spawnSync(existsSync(venv) ? venv : "python3", ["web/scripts/make-golden.py"], {
    cwd: ROOT,
    env: { ...process.env, PYTHONPATH: ROOT },
    stdio: "inherit",
  });
  const made = run.status === 0 ? readIndex() : null;
  if (!made) throw new Error("make-golden.py did not finish. The README explains the native build and .venv.");
  return made;
}

/** Raw little-endian doubles. The copy makes the buffer 8-byte aligned. */
function doubles(path: string): Float64Array {
  return new Float64Array(new Uint8Array(readFileSync(path)).buffer);
}

const goldenPath = (item: GoldenCase, name: string) => `${GOLDEN}${item.id}/${name}.bin`;

/** Columns [first, first + width) of a row-major table. */
function block(table: Float64Array, rowWidth: number, first: number, width: number): Float64Array {
  const rows = table.length / rowWidth;
  const out = new Float64Array(rows * width);
  for (let i = 0; i < rows; i++) {
    out.set(table.subarray(i * rowWidth + first, i * rowWidth + first + width), i * width);
  }
  return out;
}

export const sensorsPath = (item: GoldenCase) => goldenPath(item, "sensors");

export function readSensors(item: GoldenCase): SensorLog {
  const table = doubles(sensorsPath(item));
  const column = (i: number) => block(table, 7, i, 1);
  return {
    count: table.length / 7,
    tUs: column(0),
    kind: Uint8Array.from(column(1)),
    z1: column(2),
    z2: column(3),
    r11: column(4),
    r12: column(5),
    r22: column(6),
  };
}

export function readTruth(item: GoldenCase): Float64Array {
  return doubles(goldenPath(item, "truth"));
}

export function readNative(item: GoldenCase, method: MethodId, index: GoldenIndex): NativeReplay {
  const table = doubles(goldenPath(item, `${method}-gps`));
  const names = index.columns.gps;
  if (names.length !== GPS_WIDTH) throw new Error("unexpected GPS columns in the reference data");
  // Found by name, so a reordered file cannot silently line up with the wrong column.
  const at = (name: string, width = 1) => {
    const first = names.indexOf(name);
    if (first < 0) throw new Error(`reference data has no column ${name}`);
    return block(table, GPS_WIDTH, first, width);
  };
  return {
    state: doubles(goldenPath(item, `${method}-state`)),
    cov: method === "dr" ? null : doubles(goldenPath(item, `${method}-cov`)),
    counts: item.methods[method].counts,
    gps: {
      count: table.length / GPS_WIDTH,
      tUs: at("timestamp_us"),
      status: Uint8Array.from(at("status")),
      zx: at("z0"),
      zy: at("z1"),
      rx: at("residual_x_m"),
      ry: at("residual_y_m"),
      s00: at("s00"),
      s01: at("s01"),
      s11: at("s11"),
      nis: at("nis"),
      threshold: at("threshold"),
      pre: at("pre_x0", 6),
      post: at("post_x0", 6),
      preCov: at("pre_p00", 36),
      postCov: at("post_p00", 36),
      sinceAcceptedS: at("since_accepted_s"),
      rejectionDurationS: at("rejection_duration_s"),
    },
  };
}
