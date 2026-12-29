import type { App, Mounted } from "../core/app.ts";

/** Scenario, fault, noise and seed controls. */
export function mountControls(root: HTMLElement, _app: App): Mounted {
  root.dataset.module = "controls";
  return { destroy() {} };
}
