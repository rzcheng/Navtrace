/** The recordings that views open on when the visitor has not chosen one. */
import type { App } from "../core/app.ts";
import { DEFAULT_SPEC } from "../core/config.ts";
import type { ScenarioSpec } from "../core/contract.ts";

/** The Lab opens on this scenario. */
export const OPENING_PRESET = "dropout";

/** Case and moment at which the filters visibly differ, for views that compare them. */
export const EXAMPLE = { preset: "dropout_offset", timeS: 46 } as const;

const opened = new WeakSet<ScenarioSpec>([DEFAULT_SPEC]);

/** Notes that the recording now shown was picked by the site. */
export const markOpening = (app: App): void => void opened.add(app.store.get().spec);

/** True until the visitor changes anything. Any change makes a new spec object. */
export const isOpening = (spec: ScenarioSpec): boolean => opened.has(spec);

/** Loads the example, paused at its moment. Replays at once, so nothing flashes. */
export function openExample(app: App): void {
  app.pause();
  app.loadPreset(app.presetById(EXAMPLE.preset));
  markOpening(app);
  app.seek(EXAMPLE.timeS);
  app.runNow();
}
