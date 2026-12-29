import type { App, Mounted } from "../core/app.ts";

/** Interactive explainer: update. */
export function mountUpdate(root: HTMLElement, _app: App): Mounted {
  root.dataset.explainer = "update";
  return { destroy() {} };
}
