import type { MethodMetrics, MethodRun, MethodSeries, Recording, Truth } from "../core/contract.ts";

export function computeSeries(_truth: Truth, _run: MethodRun): MethodSeries {
  throw new Error("not implemented");
}

export function computeMetrics(_recording: Recording, _run: MethodRun, _series: MethodSeries): MethodMetrics {
  throw new Error("not implemented");
}
