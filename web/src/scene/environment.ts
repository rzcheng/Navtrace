import { Group } from "three";
import type { LayerOptions, SceneLayer } from "./layer.ts";

/** Tarmac, field, sky, lights and survey markings. */
export function createEnvironment(_options: LayerOptions): SceneLayer {
  return { object: new Group(), setResult() {}, update() {}, dispose() {} };
}
