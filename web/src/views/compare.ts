import type { App, Mounted } from "../core/app.ts";

/** Side-by-side view of the same recording through each method. */
export function mountCompare(root: HTMLElement, _app: App): Mounted {
  root.dataset.module = "compare";
  return { destroy() {} };
}
