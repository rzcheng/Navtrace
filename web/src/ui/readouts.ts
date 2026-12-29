import type { App, Mounted } from "../core/app.ts";

/** Live numbers at the playhead and whole-run metrics. */
export function mountReadouts(root: HTMLElement, _app: App): Mounted {
  root.dataset.module = "readouts";
  return { destroy() {} };
}
