import { Group } from "three";
import type { LayerOptions, SceneLayer } from "./layer.ts";

/** Live 95% position ellipses from the filter covariance. */
export function createEllipses(_options: LayerOptions): SceneLayer {
  return { object: new Group(), setResult() {}, update() {}, dispose() {} };
}
