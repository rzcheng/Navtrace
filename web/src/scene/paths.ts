import { BufferGeometry, Group, Mesh } from "three";
import type { ShaderMaterial, Vector2 } from "three";
import type { MethodId, RunResult } from "../core/contract.ts";
import { DURATION_US, GRID_SIZE, GRID_STEP_US } from "../core/contract.ts";
import { IDENTITY } from "../ui/identity.ts";
import type { LayerOptions, SceneLayer } from "./layer.ts";
import { TetherGeometry, estimateGeometry, truthGeometry } from "./path-geometry.ts";
import { ribbonMaterial } from "./path-material.ts";

/**
 * Bottom to top. The methods often lie on top of each other, so the solid
 * basic EKF goes lowest and shows through the gaps of the dashed two.
 */
const STACK: readonly MethodId[] = ["ekf", "gated", "dr"];

/** Dash and gap in meters travelled: short, solid and long, as in the charts. */
const DASH_M: Record<MethodId, readonly [number, number]> = {
  dr: [0.7, 0.8],
  ekf: [1, 0],
  gated: [1.75, 0.75],
};

/** Screen widths in CSS pixels, including the 1 px dark edges. */
const WIDTH_PX = 4.8;
const FOLLOWED_PX = 6;
/** Wider than an estimate, so the lane shows on both sides of a close one. */
const TRUTH_PX = 6.5;
const TRUTH_FOLLOWED_PX = 7.5;

/** Fine dashes, so a tether cannot be mistaken for a GPS jump. */
const TETHER_DASH_M = [0.3, 0.3] as const;

/** A tether shorter than this would be hidden under the robot. */
const TETHER_FROM_M = 0.25;
const TETHER_FULL_M = 0.8;

/**
 * Painted truth line, one ribbon per estimate, and an error tether from each
 * estimate to the robot. Vertices are uploaded once per result; the playhead
 * is a shader uniform, so scrubbing costs the same in either direction.
 */
export function createPaths(options: LayerOptions): SceneLayer {
  const object = new Group();
  object.name = "paths";
  object.visible = false;

  const ribbon = (material: ShaderMaterial, order: number, geometry = new BufferGeometry()) => {
    const mesh = new Mesh(geometry, material);
    mesh.frustumCulled = false;
    mesh.renderOrder = order;
    object.add(mesh);
    return mesh;
  };

  // Painted 20 cm wide, on the ground below the robot's shadow.
  const truthMaterial = ribbonMaterial({
    kind: "truth",
    color: IDENTITY.truth.onTarmac,
    dash: [1, 1],
    heightM: 0.006,
    widthM: 0.2,
  });
  const truth = ribbon(truthMaterial, 2);

  const estimates = STACK.filter((id) => options.methods.includes(id)).map((id, level) => {
    const color = IDENTITY[id].onTarmac;
    const material = ribbonMaterial({
      kind: "estimate",
      color,
      dash: DASH_M[id],
      heightM: 0.02 + 0.012 * level,
      widthM: 0.07,
    });
    const tetherMaterial = ribbonMaterial({ kind: "estimate", color, dash: TETHER_DASH_M, heightM: 0.06, widthM: 0 });
    const tether = new TetherGeometry();
    return {
      id,
      material,
      mesh: ribbon(material, 5 + level),
      tether,
      tetherMaterial,
      tetherMesh: ribbon(tetherMaterial, 8, tether.geometry),
    };
  });

  let result: RunResult | null = null;
  const replace = (mesh: Mesh, geometry: BufferGeometry) => {
    mesh.geometry.dispose();
    mesh.geometry = geometry;
  };

  return {
    object,

    setResult(next) {
      result = next;
      object.visible = next !== null;
      if (!next) return;
      replace(truth, truthGeometry(next.recording.truth));
      for (const { id, mesh } of estimates) replace(mesh, estimateGeometry(next.methods[id].run));
    },

    update({ state, timeS, width, height }) {
      if (!result) return;
      const prepare = (material: ShaderMaterial, widthPx: number) => {
        (material.uniforms.uHalfPane!.value as Vector2).set(width / 2, height / 2);
        material.uniforms.uWidthPx!.value = widthPx;
        material.uniforms.uTime!.value = timeS;
      };

      // The same blend of neighbouring samples that places the robot.
      const at = Math.min(DURATION_US, Math.max(0, timeS * 1e6)) / GRID_STEP_US;
      const i = Math.min(GRID_SIZE - 2, Math.floor(at));
      const mix = (values: Float64Array) => values[i]! + (at - i) * (values[i + 1]! - values[i]!);

      const { px, py } = result.recording.truth;
      truth.visible = state.visible.truth;
      prepare(truthMaterial, state.followed === "truth" ? TRUTH_FOLLOWED_PX : TRUTH_PX);

      for (const { id, material, mesh, tether, tetherMaterial, tetherMesh } of estimates) {
        mesh.visible = state.visible[id];
        prepare(material, state.followed === id ? FOLLOWED_PX : WIDTH_PX);
        tetherMesh.visible = false;
        if (!state.visible[id] || !state.visible.truth) continue;
        const { run } = result.methods[id];
        const length = tether.place(mix(run.px), mix(run.py), mix(px), mix(py));
        tetherMesh.visible = length > TETHER_FROM_M;
        prepare(tetherMaterial, WIDTH_PX);
        const fade = (length - TETHER_FROM_M) / (TETHER_FULL_M - TETHER_FROM_M);
        tetherMaterial.uniforms.uOpacity!.value = Math.min(1, Math.max(0, fade));
      }
    },

    dispose() {
      object.removeFromParent();
      truth.geometry.dispose();
      truthMaterial.dispose();
      for (const { mesh, material, tether, tetherMaterial } of estimates) {
        mesh.geometry.dispose();
        material.dispose();
        tether.geometry.dispose();
        tetherMaterial.dispose();
      }
    },
  };
}
