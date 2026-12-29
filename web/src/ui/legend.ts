import type { App, Mounted } from "../core/app.ts";

/** Path legend that doubles as visibility and camera controls. */
export function mountLegend(root: HTMLElement, _app: App): Mounted {
  root.dataset.module = "legend";
  return { destroy() {} };
}
