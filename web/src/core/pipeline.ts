import type { Engine, MethodId, MethodResult, RunResult, ScenarioSpec } from "./contract.ts";
import { sampleOnGrid } from "../engine/engine.ts";
import { computeMetrics, computeSeries } from "../metrics/metrics.ts";
import { buildRecording } from "../sim/recording.ts";

/** Simulates one recording and replays it through all three C++ methods. */
export function runScenario(engine: Engine, spec: ScenarioSpec, filterConf: string): RunResult {
  const started = performance.now();
  const recording = buildRecording(spec);
  const replay = (method: MethodId): MethodResult => {
    const run = sampleOnGrid(engine.replay(method, recording.sensors, filterConf));
    const series = computeSeries(recording.truth, run);
    return { run, series, metrics: computeMetrics(recording, run, series) };
  };
  const methods = { dr: replay("dr"), ekf: replay("ekf"), gated: replay("gated") };
  return { recording, methods, computeMs: performance.now() - started };
}
