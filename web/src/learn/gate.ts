import type { App, Mounted } from "../core/app.ts";

/** Interactive explainer: gate. */
export function mountGate(root: HTMLElement, _app: App): Mounted {
  root.dataset.explainer = "gate";
  return { destroy() {} };
}
