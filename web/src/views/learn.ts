import type { App, Mounted } from "../core/app.ts";

/** Short visual explainers of the EKF. */
export function mountLearn(root: HTMLElement, _app: App): Mounted {
  root.dataset.module = "learn";
  return { destroy() {} };
}
