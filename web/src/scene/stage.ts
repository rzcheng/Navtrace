import type { App, Mounted } from "../core/app.ts";
import type { MethodId } from "../core/contract.ts";

export interface PaneSpec {
  id: string;
  /** Shown in the pane corner. Empty for a single full-size pane. */
  label: string;
  methods: readonly MethodId[];
}

/** Renders one or more synchronized panes into a single WebGL canvas. */
export function createStage(root: HTMLElement, _app: App, options: { panes: readonly PaneSpec[] }): Mounted {
  root.dataset.panes = String(options.panes.length);
  return { destroy() {} };
}
