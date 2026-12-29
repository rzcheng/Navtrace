import type { Camera, Object3D } from "three";
import type { AppState, MethodId, RunResult } from "../core/contract.ts";
import type { Insets } from "./camera-pose.ts";

/** Passed to every layer each frame. */
export interface FrameContext {
  state: AppState;
  timeS: number;
  /** Evaluation-grid sample at or before the playhead. */
  index: number;
  /** Seconds since the previous frame, for easing only. */
  dt: number;
  camera: Camera;
  /** Pane size in CSS pixels, for screen-space line widths. */
  width: number;
  height: number;
  /** Strips at the pane edges that page panels cover, in CSS pixels. */
  insets: Insets;
}

/** One part of the 3D scene: ground, robots, trails, ellipses, GPS fixes. */
export interface SceneLayer {
  readonly object: Object3D;
  setResult(result: RunResult | null): void;
  update(frame: FrameContext): void;
  dispose(): void;
}

/** Which estimates a layer should draw. Truth is always available. */
export interface LayerOptions {
  methods: readonly MethodId[];
}

/** World (x east, y north, meters) to three.js (y up): (x, height, -y). */
export function toScene(x: number, y: number, height = 0): [number, number, number] {
  return [x, height, -y];
}
