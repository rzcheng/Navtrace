import type { App, Mounted } from "../core/app.ts";

/** Scrubber with play controls and editable fault blocks. */
export function mountTimeline(root: HTMLElement, _app: App): Mounted {
  root.dataset.module = "timeline";
  return { destroy() {} };
}
