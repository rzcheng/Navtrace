import type { App, Mounted } from "../core/app.ts";

/** Guided walk through the M2 lockout failure. */
export function mountTour(root: HTMLElement, _app: App): Mounted {
  root.dataset.module = "tour";
  return { destroy() {} };
}
