import type { App, Mounted } from "../core/app.ts";

/** Interactive explainer: bias. */
export function mountBias(root: HTMLElement, _app: App): Mounted {
  root.dataset.explainer = "bias";
  return { destroy() {} };
}
