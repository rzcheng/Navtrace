import { Color, DirectionalLight, Fog, Group, HemisphereLight, Scene, Vector3 } from "three";
import type { FrameContext, LayerOptions, SceneLayer } from "./layer.ts";
import type { PathId, RunResult } from "../core/contract.ts";
import { toScene } from "./layer.ts";
import { createGround } from "./environment-ground.ts";
import { createPaint } from "./environment-paint.ts";
import { createProps } from "./environment-props.ts";
import { createSky, HAZE_COLOR } from "./environment-sky.ts";
import { TO_SUN } from "./environment-layout.ts";

/** Half width of the shadowed square around the sun target, in meters. */
const SHADOW_HALF_M = 13;
const SHADOW_MAP_PX = 1024;
const SUN_DISTANCE_M = 40;

export interface Environment extends SceneLayer {
  /**
   * Centers the shadowed square (26 m wide) on a point in three.js scene
   * coordinates. Until the first call it follows the followed path by itself;
   * after that the caller owns it and should call it whenever the camera
   * moves on. The light direction never changes.
   */
  placeSun(target: Vector3): void;
}

/**
 * The daylight test track: ground, painted markings, props, sky and lights.
 * Adding the layer to a Scene also sets that scene's fog and background.
 * Six draw calls, plus the shadow pass. The renderer needs
 * shadowMap.enabled = true and no tone mapping, so path colors stay exact.
 */
export function createEnvironment(_options: LayerOptions): Environment {
  const object = new Group();
  object.name = "environment";

  const ground = createGround();
  const paint = createPaint();
  const props = createProps();
  const sky = createSky();
  object.add(sky.object, ground.object, paint.object, props.object);

  // three.js divides by pi for diffuse surfaces, so sun * cos(angle) + fill
  // is kept near pi: a sunlit surface then shows its own color.
  const fill = new HemisphereLight(0xe6eff5, 0xa9a795, 1.3);
  const sun = new DirectionalLight(0xfff6e6, 2.5);
  sun.castShadow = true;
  sun.shadow.mapSize.set(SHADOW_MAP_PX, SHADOW_MAP_PX);
  sun.shadow.radius = 2.5;
  sun.shadow.bias = -0.0006;
  sun.shadow.normalBias = 0.025;
  const box = sun.shadow.camera;
  box.left = box.bottom = -SHADOW_HALF_M;
  box.right = box.top = SHADOW_HALF_M;
  box.near = 5;
  box.far = SUN_DISTANCE_M + 25;
  box.updateProjectionMatrix();
  object.add(fill, sun, sun.target);

  // Move the shadow square in whole shadow texels so edges do not shimmer.
  const across = new Vector3(0, 1, 0).cross(TO_SUN).normalize();
  const along = new Vector3().crossVectors(TO_SUN, across);
  const texel = (2 * SHADOW_HALF_M) / SHADOW_MAP_PX;
  const moveSun = (target: Vector3) => {
    const a = target.dot(across);
    const b = target.dot(along);
    sun.target.position
      .copy(target)
      .addScaledVector(across, Math.round(a / texel) * texel - a)
      .addScaledVector(along, Math.round(b / texel) * texel - b);
    sun.position.copy(sun.target.position).addScaledVector(TO_SUN, SUN_DISTANCE_M);
  };
  const spot = new Vector3();
  moveSun(spot);

  // Fog and background belong to the scene, so set them once we join one.
  const fog = new Fog(HAZE_COLOR, 120, 950);
  const background = new Color(HAZE_COLOR);
  const onAdded = () => {
    if (!(object.parent instanceof Scene)) return;
    object.parent.fog = fog;
    object.parent.background = background;
  };
  object.addEventListener("added", onAdded);

  let result: RunResult | null = null;
  let placedByCaller = false;
  return {
    object,
    placeSun(target) {
      placedByCaller = true;
      moveSun(target);
    },
    setResult(next) {
      result = next;
    },
    update(frame: FrameContext) {
      if (placedByCaller) return;
      const [x, y] = positionOf(result, frame.state.followed, frame.index);
      moveSun(spot.set(...toScene(x, y)));
    },
    dispose() {
      object.removeEventListener("added", onAdded);
      const scene = object.parent;
      if (scene instanceof Scene) {
        if (scene.fog === fog) scene.fog = null;
        if (scene.background === background) scene.background = null;
      }
      object.removeFromParent();
      for (const part of [ground, paint, props, sky]) part.dispose();
      sun.dispose();
      fill.dispose();
    },
  };
}

function positionOf(result: RunResult | null, path: PathId, index: number): [number, number] {
  if (!result) return [0, 0];
  const track = path === "truth" ? result.recording.truth : result.methods[path].run;
  return [track.px[index] ?? 0, track.py[index] ?? 0];
}
