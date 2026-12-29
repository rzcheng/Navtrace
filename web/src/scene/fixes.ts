import { Group } from "three";
import type { LayerOptions, SceneLayer } from "./layer.ts";

/** GPS fixes: accepted, rejected, offset and missing. */
export function createFixes(_options: LayerOptions): SceneLayer {
  return { object: new Group(), setResult() {}, update() {}, dispose() {} };
}
