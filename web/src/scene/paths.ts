import { Group } from "three";
import type { LayerOptions, SceneLayer } from "./layer.ts";

/** Painted truth line and one ribbon per estimate. */
export function createPaths(_options: LayerOptions): SceneLayer {
  return { object: new Group(), setResult() {}, update() {}, dispose() {} };
}
