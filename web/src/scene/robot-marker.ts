import {
  BufferGeometry,
  EdgesGeometry,
  Float32BufferAttribute,
  Group,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  MeshLambertMaterial,
} from "three";
import type { MethodId } from "../core/contract.ts";
import { IDENTITY } from "../ui/identity.ts";
import { ROBOT_SCALE, robotSilhouette } from "./robot-model.ts";

/** Painted parts of each chevron arm, tip to tail. Echoes the chart dashes. */
const STROKES: Record<MethodId, readonly (readonly [number, number])[]> = {
  ekf: [[0, 1]],
  gated: [[0, 0.62], [0.78, 1]],
  dr: [[0, 0.28], [0.42, 0.64], [0.78, 1]],
};

/** A flat road chevron in drawn meters, pointing along +x. */
function chevron(method: MethodId, slot: number): BufferGeometry {
  // Chevrons nest outward so all of them show when the estimates agree.
  const tip = 1.72 + slot * 0.34;
  const thickness = 0.21;
  const sweep = 0.72;
  const reach = 1.05;
  const positions: number[] = [];
  for (const side of [1, -1]) {
    for (const [from, to] of STROKES[method]) {
      const point = (u: number, back: number) => [tip - back * thickness - u * sweep, 0, side * u * reach] as const;
      const [a, b, c, d] = [point(from, 0), point(to, 0), point(to, 1), point(from, 1)];
      // Wind each arm so that its painted face looks up.
      positions.push(...(side === 1 ? [a, d, c, a, c, b] : [a, c, d, a, b, c]).flat());
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geometry.computeBoundingSphere();
  return geometry;
}

/** Where one method believes the robot is: ground chevron plus a clear body. */
export class EstimateMarker {
  readonly object = new Group();
  private readonly ghost = new Group();
  private readonly arrow: Mesh<BufferGeometry, MeshBasicMaterial>;
  private readonly body: Mesh<BufferGeometry, MeshLambertMaterial>;
  private readonly near: Mesh<BufferGeometry, MeshBasicMaterial>;
  private readonly edges: LineSegments<EdgesGeometry, LineBasicMaterial>;

  constructor(method: MethodId, slot: number) {
    const color = IDENTITY[method].onTarmac;

    this.arrow = new Mesh(
      chevron(method, slot),
      new MeshBasicMaterial({
        color,
        transparent: true,
        depthWrite: false,
        toneMapped: false,
        polygonOffset: true,
        polygonOffsetFactor: -4,
        polygonOffsetUnits: -4,
      }),
    );
    this.arrow.position.y = 0.07;
    this.arrow.renderOrder = 10;

    const shell = robotSilhouette();
    // Depth first, so the clear body shows only its near side and not a tangle
    // of parts behind parts.
    this.near = new Mesh(
      shell,
      new MeshBasicMaterial({ colorWrite: false, transparent: true, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 }),
    );
    this.near.renderOrder = 11;
    this.body = new Mesh(
      shell,
      new MeshLambertMaterial({ color, emissive: color, emissiveIntensity: 0.35, transparent: true, depthWrite: false }),
    );
    this.body.renderOrder = 12;
    this.edges = new LineSegments(
      new EdgesGeometry(shell, 35),
      new LineBasicMaterial({ color, transparent: true, depthWrite: false, toneMapped: false }),
    );
    this.edges.renderOrder = 13;
    this.ghost.add(this.near, this.body, this.edges);
    this.ghost.scale.setScalar(ROBOT_SCALE);
    this.object.add(this.arrow, this.ghost);
  }

  /** strength 0 hides the clear body, 1 shows it fully. */
  setGhost(strength: number): void {
    this.ghost.visible = strength > 0.01;
    this.body.material.opacity = 0.42 * strength;
    this.edges.material.opacity = strength;
  }

  dispose(): void {
    for (const mesh of [this.arrow, this.near, this.body, this.edges]) {
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
  }
}
