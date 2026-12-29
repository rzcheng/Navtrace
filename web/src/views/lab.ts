import type { App, Mounted } from "../core/app.ts";

/** Main view: stage, controls, charts and timeline. */
export function mountLab(root: HTMLElement, _app: App): Mounted {
  root.dataset.module = "lab";
  return { destroy() {} };
}
