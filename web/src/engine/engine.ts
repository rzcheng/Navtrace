/**
 * Runs the repository's C++ estimator, compiled to WebAssembly by
 * engine/build.sh. This file only moves arrays in and out of wasm memory; all
 * estimation happens in src/ekf.cpp and src/replay.cpp.
 */
import type {
  Engine,
  EngineInfo,
  GpsDecisions,
  MethodId,
  MethodRun,
  RawReplay,
  SensorLog,
} from "../core/contract.ts";
import { GRID_SIZE, GRID_STEP_US, SENSOR, STATE, STATE_SIZE } from "../core/contract.ts";

type NavtraceModule = import("./generated/navtrace.mjs").NavtraceModule;

const COV_SIZE = STATE_SIZE * STATE_SIZE;
const F64 = Float64Array.BYTES_PER_ELEMENT;

/** Method numbers used by engine/bindings.cpp. */
const METHOD_NUMBER: Record<MethodId, number> = { dr: 0, ekf: 1, gated: 2 };

/** Column offsets of one GPS row, in the order engine/bindings.cpp writes them. */
const GPS_COLUMN = {
  tUs: 0,
  status: 1,
  zx: 2,
  zy: 3,
  rx: 4,
  ry: 5,
  s00: 6,
  s01: 7,
  s11: 8,
  nis: 9,
  threshold: 10,
  sinceAcceptedS: 11,
  rejectionDurationS: 12,
  pre: 13,
  post: 13 + STATE_SIZE,
  preCov: 13 + 2 * STATE_SIZE,
  postCov: 13 + 2 * STATE_SIZE + COV_SIZE,
  end: 13 + 2 * (STATE_SIZE + COV_SIZE),
} as const;

let loading: Promise<Engine> | null = null;

/** Loads the compiled C++ estimator. Later calls share the same instance. */
export function loadEngine(): Promise<Engine> {
  loading ??= startEngine().catch((error: unknown) => {
    loading = null;
    throw error;
  });
  return loading;
}

async function startEngine(): Promise<Engine> {
  const [{ default: createNavtrace }, { default: build }] = await importGenerated();
  const module = await createNavtrace();
  if (module._navtrace_gps_columns() !== GPS_COLUMN.end) {
    throw new Error("The compiled estimator does not match this page. Run: npm run engine");
  }
  const info: EngineInfo = {
    kind: "wasm",
    compiler: build.compiler,
    eigen: build.eigen,
    sources: { ...build.sources },
  };
  return { info, replay: (method, log, filterConf) => replay(module, method, log, filterConf) };
}

async function importGenerated() {
  try {
    return await Promise.all([import("./generated/navtrace.mjs"), import("./generated/info.mjs")]);
  } catch (cause) {
    throw new Error(
      "The compiled estimator could not be loaded. In a source checkout, build it with: npm run engine",
      { cause },
    );
  }
}

function replay(module: NavtraceModule, method: MethodId, log: SensorLog, filterConf: string): RawReplay {
  const { count } = log;
  const inputs = [log.tUs, log.z1, log.z2, log.r11, log.r12, log.r22];
  if (!Number.isInteger(count) || count < 0 || [...inputs, log.kind].some((column) => column.length < count)) {
    throw new Error("sensor log columns are shorter than its row count");
  }
  let gpsCount = 0;
  for (let i = 0; i < count; i++) if (log.kind[i] === SENSOR.GPS) gpsCount++;

  const allocated: number[] = [];
  const allocate = (bytes: number): number => {
    const pointer = module._malloc(Math.max(bytes, 1));
    if (pointer === 0) throw new Error("the estimator ran out of memory");
    allocated.push(pointer);
    return pointer;
  };
  try {
    const text = new TextEncoder().encode(`${filterConf}\0`);
    const textAt = allocate(text.length);
    const kindAt = allocate(count);
    const inputsAt = allocate(inputs.length * count * F64);
    const statesAt = allocate(count * STATE_SIZE * F64);
    const covAt = method === "dr" ? 0 : allocate(count * COV_SIZE * F64);
    const gpsAt = allocate(gpsCount * GPS_COLUMN.end * F64);
    const totalsAt = allocate(3 * Int32Array.BYTES_PER_ELEMENT);

    // Every allocation is done, so the heap views stay valid until the call.
    module.HEAPU8.set(text, textAt);
    module.HEAPU8.set(log.kind.subarray(0, count), kindAt);
    const columnAt = (i: number) => inputsAt + i * count * F64;
    inputs.forEach((column, i) => module.HEAPF64.set(column.subarray(0, count), columnAt(i) / F64));

    const failed = module._navtrace_run(
      METHOD_NUMBER[method],
      textAt,
      count,
      columnAt(0),
      kindAt,
      columnAt(1),
      columnAt(2),
      columnAt(3),
      columnAt(4),
      columnAt(5),
      statesAt,
      covAt,
      gpsAt,
      totalsAt,
    );
    if (failed) throw new Error(module.UTF8ToString(module._navtrace_error()));

    // slice() copies, so the results outlive the buffers freed below.
    const copyOut = (at: number, length: number) => module.HEAPF64.slice(at / F64, at / F64 + length);
    const totals = module.HEAP32.slice(totalsAt / 4, totalsAt / 4 + 3);
    return {
      method,
      count,
      tUs: log.tUs.slice(0, count),
      state: copyOut(statesAt, count * STATE_SIZE),
      cov: covAt === 0 ? null : copyOut(covAt, count * COV_SIZE),
      gps: splitGpsRows(copyOut(gpsAt, gpsCount * GPS_COLUMN.end), gpsCount),
      accepted: totals[0]!,
      rejected: totals[1]!,
      ignored: totals[2]!,
    };
  } finally {
    for (const pointer of allocated) module._free(pointer);
  }
}

/** Turns row-major GPS rows into the column arrays of the shared format. */
function splitGpsRows(rows: Float64Array, count: number): GpsDecisions {
  const block = (offset: number, width: number): Float64Array => {
    const values = new Float64Array(count * width);
    for (let i = 0; i < count; i++) {
      const start = i * GPS_COLUMN.end + offset;
      values.set(rows.subarray(start, start + width), i * width);
    }
    return values;
  };
  const column = (offset: number) => block(offset, 1);
  return {
    count,
    tUs: column(GPS_COLUMN.tUs),
    status: Uint8Array.from(column(GPS_COLUMN.status)),
    zx: column(GPS_COLUMN.zx),
    zy: column(GPS_COLUMN.zy),
    rx: column(GPS_COLUMN.rx),
    ry: column(GPS_COLUMN.ry),
    s00: column(GPS_COLUMN.s00),
    s01: column(GPS_COLUMN.s01),
    s11: column(GPS_COLUMN.s11),
    nis: column(GPS_COLUMN.nis),
    threshold: column(GPS_COLUMN.threshold),
    pre: block(GPS_COLUMN.pre, STATE_SIZE),
    post: block(GPS_COLUMN.post, STATE_SIZE),
    preCov: block(GPS_COLUMN.preCov, COV_SIZE),
    postCov: block(GPS_COLUMN.postCov, COV_SIZE),
    sinceAcceptedS: column(GPS_COLUMN.sinceAcceptedS),
    rejectionDurationS: column(GPS_COLUMN.rejectionDurationS),
  };
}

/**
 * Keeps the last row at each 100 Hz grid time, after all same-time events.
 * Like tools/evaluate.py it never interpolates: a missing grid time is an error.
 */
export function sampleOnGrid(raw: RawReplay): MethodRun {
  const column = () => new Float64Array(GRID_SIZE);
  const run: MethodRun = {
    method: raw.method,
    px: column(),
    py: column(),
    yaw: column(),
    speed: column(),
    omega: column(),
    bias: column(),
    cov: raw.cov && new Float64Array(GRID_SIZE * COV_SIZE),
    gps: raw.gps,
  };
  let row = 0;
  for (let k = 0; k < GRID_SIZE; k++) {
    const tUs = k * GRID_STEP_US;
    while (row < raw.count && raw.tUs[row]! <= tUs) row++;
    const last = row - 1;
    if (last < 0 || raw.tUs[last] !== tUs) throw new Error(`replay has no row at the grid time ${tUs} us`);
    const at = last * STATE_SIZE;
    run.px[k] = raw.state[at + STATE.PX]!;
    run.py[k] = raw.state[at + STATE.PY]!;
    run.yaw[k] = raw.state[at + STATE.YAW]!;
    run.speed[k] = raw.state[at + STATE.SPEED]!;
    run.omega[k] = raw.state[at + STATE.OMEGA]!;
    run.bias[k] = raw.state[at + STATE.BIAS]!;
    if (run.cov && raw.cov) run.cov.set(raw.cov.subarray(last * COV_SIZE, (last + 1) * COV_SIZE), k * COV_SIZE);
  }
  return run;
}
