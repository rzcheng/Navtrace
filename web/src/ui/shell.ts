import type { App, Mounted } from "../core/app.ts";
import type { ViewId } from "../core/contract.ts";
import { mountCompare } from "../views/compare.ts";
import { mountEvidence } from "../views/evidence.ts";
import { mountLab } from "../views/lab.ts";
import { mountLearn } from "../views/learn.ts";
import { mountTour } from "../views/tour.ts";

const VIEWS: Record<ViewId, (root: HTMLElement, app: App) => Mounted> = {
  lab: mountLab,
  compare: mountCompare,
  tour: mountTour,
  learn: mountLearn,
  evidence: mountEvidence,
};

/** Header, navigation and routing. Only the active view is mounted. */
export function mountShell(root: HTMLElement, app: App): Mounted {
  const main = document.createElement("main");
  root.append(main);
  let mounted: Mounted | null = null;
  const stop = app.store.watch((s) => s.view, (view) => {
    mounted?.destroy();
    main.replaceChildren();
    mounted = VIEWS[view](main, app);
  });
  return {
    destroy() {
      stop();
      mounted?.destroy();
      main.remove();
    },
  };
}
