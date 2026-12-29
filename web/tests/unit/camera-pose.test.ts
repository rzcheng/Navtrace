import { describe, expect, it } from "vitest";
import type { Pose, Vec } from "../../src/scene/camera-pose.ts";
import { FOV, cameraPosition, framePoints, groundAt, lensFor, limitPose } from "../../src/scene/camera-pose.ts";

const SIZE = { width: 1440, height: 660 };
const INSETS = { left: 312, right: 364, top: 0, bottom: 68 };
const lens = lensFor(SIZE.width, SIZE.height, INSETS);

/** CSS pixels right of and below the pane center, worked out from the angles. */
function project(pose: Pose, [x, y, h]: Vec): { x: number; y: number } {
  const eye = cameraPosition(pose);
  const d = [x - eye[0], y - eye[1], h - eye[2]] as const;
  const [ca, sa] = [Math.cos(pose.azimuth), Math.sin(pose.azimuth)];
  const [cp, sp] = [Math.cos(pose.polar), Math.sin(pose.polar)];
  const depth = -(d[0] * sp * ca + d[1] * sp * sa + d[2] * cp);
  const right = -d[0] * sa + d[1] * ca;
  const up = -d[0] * cp * ca - d[1] * cp * sa + d[2] * sp;
  const perPx = (2 * Math.tan(FOV / 2)) / SIZE.height;
  return { x: right / depth / perPx + pose.shiftX, y: -up / depth / perPx + pose.shiftY };
}

const POINTS: Vec[] = [[0, 0, 0], [40, 5, 0], [70, 45, 0], [20, 30, 2]];

describe("camera framing", () => {
  it("keeps every point in the part of the pane that panels leave free", () => {
    for (const azimuth of [-2.4, -Math.PI / 2, 0.3]) {
      for (const polar of [0.02, 0.7, 1.1]) {
        const pose = framePoints(POINTS, azimuth, polar, lens);
        for (const p of POINTS.map((point) => project(pose, point))) {
          expect(p.x).toBeGreaterThan(INSETS.left - SIZE.width / 2);
          expect(p.x).toBeLessThan(SIZE.width / 2 - INSETS.right);
          expect(p.y).toBeGreaterThan(-SIZE.height / 2);
          expect(p.y).toBeLessThan(SIZE.height / 2 - INSETS.bottom);
        }
      }
    }
  });

  it("finds the ground point under a pixel", () => {
    const pose = framePoints(POINTS, -2.4, 0.9, lens);
    const at = project(pose, [31, 17, 0]);
    const found = groundAt(pose, lens, at.x, at.y)!;
    expect(found.x).toBeCloseTo(31, 6);
    expect(found.y).toBeCloseTo(17, 6);
  });

  it("never lets the camera go under the ground", () => {
    const pose = framePoints(POINTS, 0, 0.9, lens);
    const low = limitPose({ ...pose, polar: 3, logDistance: 0 }, { x0: -50, x1: 100, y0: -50, y1: 100 });
    expect(cameraPosition(low)[2]).toBeGreaterThan(0.89);
  });
});
