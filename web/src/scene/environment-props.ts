import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Color,
  CylinderGeometry,
  ExtrudeGeometry,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshLambertMaterial,
  Quaternion,
  Shape,
  SphereGeometry,
  Vector3,
} from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { toScene } from "./layer.ts";
import { BARRIERS, BARRIER_LENGTH_M, CONES, MAST } from "./environment-layout.ts";
import type { Placement } from "./environment-layout.ts";

const UP = new Vector3(0, 1, 0);

/** Drops texture coordinates and paints a whole part one color. */
function part(geometry: BufferGeometry, color: number, x = 0, y = 0, z = 0): BufferGeometry {
  const flat = geometry.index ? geometry.toNonIndexed() : geometry.clone();
  geometry.dispose();
  flat.deleteAttribute("uv");
  flat.translate(x, y, z);
  const { r, g, b } = new Color(color);
  const count = flat.getAttribute("position").count;
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) colors.set([r, g, b], i * 3);
  flat.setAttribute("color", new BufferAttribute(colors, 3));
  return flat;
}

function merge(parts: BufferGeometry[]): BufferGeometry {
  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

/** A thin round bar between two points. */
function bar(from: [number, number, number], to: [number, number, number], radius: number, color: number) {
  const a = new Vector3(...from);
  const b = new Vector3(...to);
  const span = b.clone().sub(a);
  const geometry = new CylinderGeometry(radius, radius, span.length(), 8);
  geometry.applyQuaternion(new Quaternion().setFromUnitVectors(UP, span.normalize()));
  const middle = a.add(b).multiplyScalar(0.5);
  return part(geometry, color, middle.x, middle.y, middle.z);
}

const STEEL = 0x9ba1a5;
const WHITE = 0xeff0ec;

/** Survey mast: guyed pole, choke-ring antenna under a dome, equipment box. */
export function mastGeometry(): BufferGeometry {
  const top = 3.6;
  const parts = [
    part(new BoxGeometry(1.7, 0.14, 1.7), 0xb4b3ab, 0, 0.07, 0),
    part(new CylinderGeometry(0.055, 0.07, top, 12), STEEL, 0, top / 2, 0),
    part(new CylinderGeometry(0.16, 0.16, 0.05, 16), 0x6d7276, 0, 0.165, 0),
    part(new CylinderGeometry(0.3, 0.3, 0.035, 28), 0xc9ccca, 0, top, 0),
    part(new CylinderGeometry(0.27, 0.27, 0.09, 28), 0x777c80, 0, top + 0.06, 0),
    part(new CylinderGeometry(0.3, 0.3, 0.02, 28), 0xc9ccca, 0, top + 0.115, 0),
    part(new SphereGeometry(0.23, 24, 10, 0, 2 * Math.PI, 0, Math.PI / 2), WHITE, 0, top + 0.12, 0),
    part(new BoxGeometry(0.5, 0.62, 0.3), 0xd5d8d4, 0, 1.15, 0.22),
    part(new BoxGeometry(0.42, 0.54, 0.02), 0xc0c4c0, 0, 1.15, 0.38),
    part(new BoxGeometry(0.58, 0.04, 0.38), 0xa9aeab, 0, 1.48, 0.22),
  ];
  for (let i = 0; i < 3; i++) {
    const a = Math.PI / 6 + (i * 2 * Math.PI) / 3;
    parts.push(bar([0.76 * Math.cos(a), 0.14, 0.76 * Math.sin(a)], [0, 1.9, 0], 0.024, STEEL));
  }
  return merge(parts);
}

export function coneGeometry(): BufferGeometry {
  const body = (y0: number, y1: number, color: number) => {
    const radius = (y: number) => 0.18 - 0.19 * y;
    return part(new CylinderGeometry(radius(y1), radius(y0), y1 - y0, 18, 1, false), color, 0, (y0 + y1) / 2, 0);
  };
  const yellow = 0xe3b21c;
  return merge([
    part(new BoxGeometry(0.46, 0.05, 0.46), 0x2b2c2e, 0, 0.025, 0),
    body(0.05, 0.34, yellow),
    body(0.34, 0.54, WHITE),
    body(0.54, 0.78, yellow),
  ]);
}

/** Concrete safety barrier with the usual sloped foot, long axis along x. */
export function barrierGeometry(): BufferGeometry {
  const profile = new Shape();
  profile.moveTo(-0.29, 0);
  for (const [z, y] of [[0.29, 0], [0.29, 0.08], [0.13, 0.28], [0.08, 0.8], [-0.08, 0.8], [-0.13, 0.28], [-0.29, 0.08]]) {
    profile.lineTo(z!, y!);
  }
  const solid = new ExtrudeGeometry(profile, { depth: BARRIER_LENGTH_M, bevelEnabled: false, steps: 1 });
  solid.translate(0, 0, -BARRIER_LENGTH_M / 2);
  solid.rotateY(Math.PI / 2);
  return part(solid, 0xffffff);
}

/** Pose of a prop in the three.js scene. */
export function placementMatrix({ x, y, yaw }: Placement): Matrix4 {
  return new Matrix4().makeRotationY(yaw).setPosition(...toScene(x, y));
}

/**
 * Cones, barriers and the GPS reference mast: three draw calls. They never
 * move, so their shadows are painted into the ground texture instead of being
 * redrawn in the shadow map.
 */
export function createProps(): { object: Group; dispose(): void } {
  const material = new MeshLambertMaterial({ vertexColors: true });
  const group = new Group();
  group.name = "props";

  const mast = new Mesh(mastGeometry(), material);
  mast.applyMatrix4(placementMatrix({ ...MAST, yaw: 0 }));
  group.add(mast);

  const instances = (geometry: BufferGeometry, places: readonly Placement[]) => {
    const mesh = new InstancedMesh(geometry, material, places.length);
    places.forEach((place, i) => mesh.setMatrixAt(i, placementMatrix(place)));
    mesh.computeBoundingSphere();
    group.add(mesh);
    return mesh;
  };
  const cones = instances(coneGeometry(), CONES);
  const barriers = instances(barrierGeometry(), BARRIERS);
  const shade = new Color();
  BARRIERS.forEach((_, i) => barriers.setColorAt(i, shade.set(i % 2 ? 0xd9dad5 : 0xc4c5bf)));

  return {
    object: group,
    dispose() {
      mast.geometry.dispose();
      for (const mesh of [cones, barriers]) {
        mesh.geometry.dispose();
        mesh.dispose();
      }
      material.dispose();
    },
  };
}
