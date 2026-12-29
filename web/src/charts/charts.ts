import type { App, Mounted } from "../core/app.ts";
import type { MethodId } from "../core/contract.ts";

export type ChartId = "error" | "uncertainty" | "nis" | "heading" | "bias";

/** Mounts one live time chart that shares the app playhead. */
export function mountChart(
  root: HTMLElement,
  _app: App,
  options: { chart: ChartId; methods?: readonly MethodId[]; height?: number },
): Mounted {
  root.dataset.chart = options.chart;
  return { destroy() {} };
}
