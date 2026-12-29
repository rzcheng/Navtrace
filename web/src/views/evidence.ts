import type { App, Mounted } from "../core/app.ts";

/** Published study results and how this page was checked. */
export function mountEvidence(root: HTMLElement, _app: App): Mounted {
  root.dataset.module = "evidence";
  return { destroy() {} };
}
