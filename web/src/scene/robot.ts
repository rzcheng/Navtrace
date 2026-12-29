import { Group } from "three";
import type { LayerOptions, SceneLayer } from "./layer.ts";

/** The robot at its true pose, plus a marker for each estimate. */
export function createRobots(_options: LayerOptions): SceneLayer {
  return { object: new Group(), setResult() {}, update() {}, dispose() {} };
}
