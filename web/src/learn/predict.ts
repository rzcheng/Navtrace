import type { App, Mounted } from "../core/app.ts";

/** Interactive explainer: predict. */
export function mountPredict(root: HTMLElement, _app: App): Mounted {
  root.dataset.explainer = "predict";
  return { destroy() {} };
}
