import {
  BoxGeometry,
  BufferGeometry,
  CatmullRomCurve3,
  CanvasTexture,
  ConeGeometry,
  CylinderGeometry,
  DoubleSide,
  ExtrudeGeometry,
  Group,
  LatheGeometry,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PlaneGeometry,
  RingGeometry,
  Shape,
  SphereGeometry,
  SRGBColorSpace,
  TorusGeometry,
  TubeGeometry,
  Vector2,
  Vector3,
} from "three";
import type { Camera, Material } from "three";
import { mergeGeometries, toCreasedNormals } from "three/addons/utils/BufferGeometryUtils.js";
import type { GpsReading } from "./robot-gps.ts";

/**
 * The robot is 1.0 m x 0.7 m but drawn this many times larger, so it can be
 * read from across the track. Its position and heading are never scaled.
 */
export const ROBOT_SCALE = 2;

// Unscaled meters. Local axes: x forward, y up, z to the robot's right.
const WHEEL_RADIUS = 0.16;
const WHEEL_WIDTH = 0.115;
const AXLE_X = 0.29;
const HALF_TRACK = 0.29;
const DECK_Y = 0.43;
const PUCK_Y = 0.93;

const COLORS = {
  shell: "#f2f2ee",
  dark: "#303338",
  rubber: "#1b1c1e",
  metal: "#b4b8b4",
  lens: "#fff4d6",
  // Lighter versions of --good and --bad, for use against dark tarmac.
  accepted: "#4fd18b",
  rejected: "#ff5c50",
  received: "#ffffff",
  off: "#565a60",
};

/** Moves a geometry into place and gives it the plain layout merging needs. */
function part(geometry: BufferGeometry, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0): BufferGeometry {
  geometry.rotateX(rx).rotateY(ry).rotateZ(rz).translate(x, y, z);
  const flat = geometry.index ? geometry.toNonIndexed() : geometry;
  if (flat !== geometry) geometry.dispose();
  flat.deleteAttribute("uv");
  return flat;
}

function merged(parts: BufferGeometry[]): BufferGeometry {
  const geometry = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return geometry;
}

/** Side view of the body, nose to +x, with its wheel arches. */
function bodyProfile(): Shape {
  const floor = 0.215;
  const shape = new Shape();
  shape.moveTo(-0.485, floor);
  shape.lineTo(-0.485, 0.35);
  shape.quadraticCurveTo(-0.485, 0.415, -0.42, 0.415);
  shape.lineTo(0.24, 0.415);
  shape.quadraticCurveTo(0.29, 0.415, 0.33, 0.385);
  shape.lineTo(0.455, 0.295);
  shape.quadraticCurveTo(0.485, 0.27, 0.485, 0.24);
  shape.lineTo(0.485, floor);
  const radius = 0.185;
  const start = Math.asin((floor - WHEEL_RADIUS) / radius);
  shape.absarc(AXLE_X, WHEEL_RADIUS, radius, start, Math.PI - start, false);
  shape.absarc(-AXLE_X, WHEEL_RADIUS, radius, start, Math.PI - start, false);
  shape.closePath();
  return shape;
}

/** Extrudes the side view across the robot, centered on its midline. */
function extrudeBody(shape: Shape, width: number, bevel: number): BufferGeometry {
  const depth = width - 2 * bevel;
  const geometry = new ExtrudeGeometry(shape, {
    depth,
    bevelEnabled: bevel > 0,
    bevelSize: bevel,
    bevelThickness: bevel,
    bevelSegments: 4,
    curveSegments: 14,
  });
  geometry.translate(0, 0, -depth / 2);
  return geometry;
}

function roundedPlate(length: number, width: number, height: number, radius: number): BufferGeometry {
  const x = length / 2;
  const y = width / 2;
  const s = new Shape();
  s.moveTo(-x + radius, -y);
  s.lineTo(x - radius, -y);
  s.quadraticCurveTo(x, -y, x, -y + radius);
  s.lineTo(x, y - radius);
  s.quadraticCurveTo(x, y, x - radius, y);
  s.lineTo(-x + radius, y);
  s.quadraticCurveTo(-x, y, -x, y - radius);
  s.lineTo(-x, -y + radius);
  s.quadraticCurveTo(-x, -y, -x + radius, -y);
  const bevel = Math.min(0.006, height / 3);
  return new ExtrudeGeometry(s, {
    depth: height - 2 * bevel,
    bevelSize: bevel,
    bevelThickness: bevel,
    bevelSegments: 2,
    curveSegments: 6,
  }).rotateX(-Math.PI / 2);
}

function tireGeometry(): BufferGeometry {
  const w = WHEEL_WIDTH / 2;
  const r = WHEEL_RADIUS - 0.01;
  const profile = [
    new Vector2(0.098, -w),
    new Vector2(r - 0.022, -w),
    new Vector2(r - 0.005, -w * 0.82),
    new Vector2(r, -w * 0.55),
    new Vector2(r, w * 0.55),
    new Vector2(r - 0.005, w * 0.82),
    new Vector2(r - 0.022, w),
    new Vector2(0.098, w),
  ];
  const parts = [part(new LatheGeometry(profile, 36), 0, 0, 0, Math.PI / 2)];
  const lugs = 16;
  for (let i = 0; i < lugs * 2; i++) {
    // Two staggered rows of angled blocks, like a small field tire.
    const side = i % 2 === 0 ? 1 : -1;
    const lug = new BoxGeometry(0.02, 0.016, w * 0.95);
    lug.rotateY(side * 0.45).translate(0, r + 0.002, (side * w) / 2);
    parts.push(part(lug, 0, 0, 0, 0, 0, (i / (lugs * 2)) * Math.PI * 2));
  }
  return merged(parts);
}

function hubGeometry(): BufferGeometry {
  const parts = [
    part(new CylinderGeometry(0.034, 0.034, WHEEL_WIDTH + 0.012, 20), 0, 0, 0, Math.PI / 2),
    part(new TorusGeometry(0.094, 0.009, 8, 36), 0, 0, WHEEL_WIDTH / 2 - 0.004),
    part(new TorusGeometry(0.094, 0.009, 8, 36), 0, 0, -WHEEL_WIDTH / 2 + 0.004),
  ];
  // Five spokes make the rolling speed easy to see.
  for (let i = 0; i < 5; i++) {
    const spoke = new BoxGeometry(0.024, 0.075, WHEEL_WIDTH - 0.03).translate(0, 0.06, 0);
    parts.push(part(spoke, 0, 0, 0, 0, 0, (i / 5) * Math.PI * 2));
  }
  return merged(parts);
}

function softShadow(): CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 128;
  const g = canvas.getContext("2d")!;
  const fade = g.createRadialGradient(64, 64, 18, 64, 64, 64);
  fade.addColorStop(0, "rgba(0,0,0,0.62)");
  fade.addColorStop(0.55, "rgba(0,0,0,0.3)");
  fade.addColorStop(1, "rgba(0,0,0,0)");
  g.fillStyle = fade;
  g.fillRect(0, 0, 128, 128);
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

/** A plain outline of the robot, for drawing where an estimate puts it. */
export function robotSilhouette(): BufferGeometry {
  const wheels = [1, -1].flatMap((x) =>
    [1, -1].map((side) =>
      part(
        new CylinderGeometry(WHEEL_RADIUS, WHEEL_RADIUS, WHEEL_WIDTH, 24),
        x * AXLE_X,
        WHEEL_RADIUS,
        side * HALF_TRACK,
        Math.PI / 2,
      ),
    ),
  );
  return merged([
    part(extrudeBody(bodyProfile(), 2 * HALF_TRACK - WHEEL_WIDTH, 0)),
    part(new CylinderGeometry(0.02, 0.02, PUCK_Y - DECK_Y, 10), 0, (PUCK_Y + DECK_Y) / 2 - 0.02, 0),
    part(new CylinderGeometry(0.09, 0.076, 0.06, 24), 0, PUCK_Y, 0),
    ...wheels,
  ]);
}

/** The physical robot. The caller places it at the true pose. */
export class RobotModel {
  readonly object = new Group();
  private readonly geometries: BufferGeometry[] = [];
  private readonly materials: Material[] = [];
  private readonly shadowMap = softShadow();
  private readonly wheels: { mesh: Group; side: number }[] = [];
  private readonly lamp: MeshStandardMaterial;
  private readonly pulse: Mesh<BufferGeometry, MeshBasicMaterial>;
  private readonly cross: Mesh<BufferGeometry, MeshBasicMaterial>;
  private readonly gap: Mesh<BufferGeometry, MeshBasicMaterial>;

  constructor() {
    this.object.scale.setScalar(ROBOT_SCALE);

    const shell = this.keep(new MeshStandardMaterial({ color: COLORS.shell, roughness: 0.42 }));
    const dark = this.keep(new MeshStandardMaterial({ color: COLORS.dark, roughness: 0.7 }));
    const rubber = this.keep(new MeshStandardMaterial({ color: COLORS.rubber, roughness: 0.95 }));
    const metal = this.keep(new MeshStandardMaterial({ color: COLORS.metal, roughness: 0.4, metalness: 0.25 }));
    const lens = this.keep(
      new MeshStandardMaterial({ color: COLORS.lens, emissive: COLORS.lens, emissiveIntensity: 0.7, roughness: 0.2 }),
    );
    this.lamp = this.keep(new MeshStandardMaterial({ color: COLORS.off, roughness: 0.35 }));

    // Nose slope, used to lay the face plate and lights flat on it.
    const slope = Math.atan2(0.09, 0.125);
    const onNose = (g: BufferGeometry, along: number, z: number, lift: number) =>
      part(g.translate(along, lift, z), 0.393, 0.355, 0, 0, 0, -slope);

    const body = toCreasedNormals(extrudeBody(bodyProfile(), 0.66, 0.014), 0.7);
    this.add(
      shell,
      part(body),
      // Dome over the antenna, and the gyro housing on the rear deck.
      part(new SphereGeometry(0.088, 28, 10, 0, Math.PI * 2, 0, Math.PI / 2).scale(1, 0.42, 1), 0, PUCK_Y, 0),
      part(roundedPlate(0.15, 0.13, 0.07, 0.015), -0.3, DECK_Y + 0.012, 0.13),
    );
    this.add(
      dark,
      part(new BoxGeometry(0.86, 0.2, 0.4), 0, 0.2, 0),
      part(roundedPlate(0.66, 0.54, 0.014, 0.03), -0.11, DECK_Y - 0.004, 0),
      onNose(roundedPlate(0.115, 0.5, 0.016, 0.03), 0, 0, 0.002),
      part(new CylinderGeometry(0.09, 0.076, 0.028, 28), 0, PUCK_Y - 0.014, 0),
      part(new CylinderGeometry(0.018, 0.018, 0.06, 12), 0, PUCK_Y - 0.055, 0),
      // Axles, bumpers, and the turn arrow drawn on top of the gyro.
      part(new CylinderGeometry(0.02, 0.02, 0.56, 10), AXLE_X, WHEEL_RADIUS, 0, Math.PI / 2),
      part(new CylinderGeometry(0.02, 0.02, 0.56, 10), -AXLE_X, WHEEL_RADIUS, 0, Math.PI / 2),
      part(roundedPlate(0.035, 0.6, 0.05, 0.015), 0.485, 0.2, 0),
      part(roundedPlate(0.035, 0.6, 0.05, 0.015), -0.485, 0.2, 0),
      part(new TorusGeometry(0.034, 0.005, 6, 24, Math.PI * 1.5), -0.3, DECK_Y + 0.085, 0.13, -Math.PI / 2),
      part(new ConeGeometry(0.014, 0.026, 10), -0.292, DECK_Y + 0.085, 0.164, 0, 0, -Math.PI / 2),
    );
    this.add(
      metal,
      part(new CylinderGeometry(0.014, 0.014, 0.38, 14), 0, DECK_Y + 0.19, 0),
      part(new CylinderGeometry(0.045, 0.055, 0.03, 20), 0, DECK_Y + 0.02, 0),
    );
    const cable = new CatmullRomCurve3([
      new Vector3(-0.23, DECK_Y + 0.045, 0.12),
      new Vector3(-0.16, DECK_Y + 0.03, 0.1),
      new Vector3(-0.09, DECK_Y + 0.02, 0.02),
      new Vector3(-0.03, DECK_Y + 0.05, 0.0),
      new Vector3(-0.016, DECK_Y + 0.16, 0.0),
    ]);
    this.add(rubber, part(new TubeGeometry(cable, 24, 0.008, 6)));
    this.add(
      lens,
      onNose(new CylinderGeometry(0.036, 0.036, 0.012, 24), 0.004, 0.15, 0.022),
      onNose(new CylinderGeometry(0.036, 0.036, 0.012, 24), 0.004, -0.15, 0.022),
    );
    this.add(this.lamp, part(new CylinderGeometry(0.044, 0.044, 0.075, 24), 0, PUCK_Y - 0.115, 0));

    const tire = this.own(tireGeometry());
    const hub = this.own(hubGeometry());
    for (const [x, side] of [[1, 1], [1, -1], [-1, 1], [-1, -1]] as const) {
      const wheel = new Group();
      for (const mesh of [new Mesh(tire, rubber), new Mesh(hub, metal)]) {
        mesh.castShadow = true;
        wheel.add(mesh);
      }
      wheel.position.set(x * AXLE_X, WHEEL_RADIUS, side * HALF_TRACK);
      this.wheels.push({ mesh: wheel, side });
      this.object.add(wheel);
    }

    const shadow = new Mesh(
      this.own(new PlaneGeometry(1.5, 1.15).rotateX(-Math.PI / 2)),
      this.keep(new MeshBasicMaterial({ map: this.shadowMap, transparent: true, depthWrite: false, toneMapped: false })),
    );
    shadow.position.y = 0.012;
    shadow.renderOrder = 4;
    this.object.add(shadow);

    // Signal shapes around the antenna: closed ring, cross, or broken ring.
    this.pulse = this.signal(new RingGeometry(0.93, 1, 48).rotateX(-Math.PI / 2), COLORS.accepted);
    this.gap = this.signal(
      merged([0, 1, 2, 3].map((i) => part(new RingGeometry(0.13, 0.155, 12, 1, (i * Math.PI) / 2 + 0.3, 0.97)))),
      "#ffffff",
    );
    this.cross = this.signal(
      merged([1, -1].map((s) => part(new PlaneGeometry(0.3, 0.05), 0, 0, 0, 0, 0, (s * Math.PI) / 4))),
      COLORS.rejected,
    );
    this.pulse.position.y = PUCK_Y;
    this.gap.position.y = this.cross.position.y = PUCK_Y + 0.21;
  }

  /**
   * Turns the wheels for a distance driven and a total heading change. The
   * angle uses the drawn wheel size, so the tires never slide on the ground.
   */
  roll(distanceM: number, headingRad: number): void {
    for (const { mesh, side } of this.wheels) {
      // Right wheels (side = 1) travel farther in a counterclockwise turn.
      const path = distanceM + side * headingRad * HALF_TRACK * ROBOT_SCALE;
      mesh.rotation.z = -(path / (WHEEL_RADIUS * ROBOT_SCALE)) % (Math.PI * 2);
    }
  }

  showGps(reading: GpsReading, timeS: number, animate: boolean, camera: Camera): void {
    const { state, ageS } = reading;
    const lit = state !== "missing";
    const color = state === "missing" ? COLORS.off : COLORS[state];
    // Every fix flashes the lamp, which then dims until the next one.
    const flash = animate && lit ? Math.max(0, 1 - ageS / 0.2) : 0.5;
    this.lamp.color.set(color);
    this.lamp.emissive.set(lit ? color : "#000000");
    this.lamp.emissiveIntensity = lit ? 0.45 + 0.55 * flash : 0;

    this.pulse.visible = state === "accepted" || state === "received";
    if (this.pulse.visible) {
      const spread = animate ? Math.min(1, ageS / 0.2) : 0.35;
      this.pulse.material.color.set(color);
      this.pulse.scale.setScalar(0.12 + 0.2 * spread);
      this.pulse.material.opacity = animate ? 1 - spread : 0.8;
    }

    this.gap.visible = state === "missing";
    this.gap.material.opacity = animate && timeS % 1 > 0.6 ? 0.35 : 0.95;
    this.cross.visible = state === "rejected";
    this.cross.scale.setScalar(animate ? 1 + 0.35 * flash : 1);
    // Undo the robot's own heading so the flat shapes face the viewer.
    for (const sign of [this.gap, this.cross]) {
      sign.quaternion.copy(this.object.quaternion).invert().multiply(camera.quaternion);
    }
  }

  dispose(): void {
    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) m.dispose();
    this.shadowMap.dispose();
  }

  private keep<T extends Material>(material: T): T {
    this.materials.push(material);
    return material;
  }

  private own<T extends BufferGeometry>(geometry: T): T {
    this.geometries.push(geometry);
    return geometry;
  }

  private add(material: Material, ...parts: BufferGeometry[]): void {
    const mesh = new Mesh(this.own(merged(parts)), material);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.object.add(mesh);
  }

  private signal(geometry: BufferGeometry, color: string): Mesh<BufferGeometry, MeshBasicMaterial> {
    const material = this.keep(
      new MeshBasicMaterial({ color, transparent: true, depthWrite: false, side: DoubleSide, toneMapped: false }),
    );
    const mesh = new Mesh(this.own(geometry), material);
    mesh.renderOrder = 30;
    mesh.visible = false;
    this.object.add(mesh);
    return mesh;
  }
}
