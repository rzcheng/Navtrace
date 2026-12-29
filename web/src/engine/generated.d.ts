/** Types for the files that engine/build.sh writes into generated/. */

declare module "*/generated/navtrace.mjs" {
  /** The C interface in engine/bindings.cpp. Pointers are byte offsets. */
  export interface NavtraceModule {
    /** Replaced whenever the wasm memory grows, so read them after each call. */
    HEAPU8: Uint8Array;
    HEAP32: Int32Array;
    HEAPF64: Float64Array;
    UTF8ToString(pointer: number): string;
    _malloc(bytes: number): number;
    _free(pointer: number): void;
    _navtrace_gps_columns(): number;
    _navtrace_error(): number;
    _navtrace_run(
      method: number,
      configText: number,
      count: number,
      timestampUs: number,
      kind: number,
      z1: number,
      z2: number,
      r11: number,
      r12: number,
      r22: number,
      states: number,
      covariances: number,
      gpsRows: number,
      totals: number,
    ): number;
  }
  export default function createNavtrace(): Promise<NavtraceModule>;
}

declare module "*/generated/info.mjs" {
  const info: {
    compiler: string;
    eigen: string;
    /** SHA-256 of scenarios/filter.conf when the engine was built. */
    filterConf: string;
    /** SHA-256 of each estimator source and header that was compiled. */
    sources: Record<string, string>;
  };
  export default info;
}
