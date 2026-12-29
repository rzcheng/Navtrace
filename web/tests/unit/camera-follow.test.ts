import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import type { Preset, RunResult } from "../../src/core/contract.ts";
import { METHODS } from "../../src/core/contract.ts";
import { runScenario } from "../../src/core/pipeline.ts";
import { parsePresets, specFromSettings, withPreset } from "../../src/core/scenario.ts";
import { loadEngine } from "../../src/engine/engine.ts";
import { Follower } from "../../src/scene/camera-follow.ts";
import type { Pose } from "../../src/scene/camera-pose.ts";
import { cameraPosition, depthOf, FOV, lensFor, poseSize, pxPerMeterAt, subtractPose } from "../../src/scene/camera-pose.ts";

const ROOT = new URL("../../../scenarios/", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, ROOT), "utf8");
const protocol = JSON.parse(read("gps_faults.json"));
const PRESETS: Preset[] = parsePresets(protocol);

const PANES = [
  { name: "lab", width: 1440, height: 663, insets: { left: 312, right: 364, top: 64, bottom: 50 } },
  { name: "compare", width: 477, height: 360, insets: { left: 0, right: 0, top: 88, bottom: 0 } },
  { name: "phone", width: 390, height: 258, insets: { left: 0, right: 0, top: 88, bottom: 0 } },
];
const ANGLE = { azimuth: (-127 * Math.PI) / 180, polar: (58 * Math.PI) / 180 };

/** CSS pixels from the pane's top left corner. */
function project(pose: Pose, x: number, y: number, width: number, height: number): { x: number; y: number } {
  const eye = cameraPosition(pose);
  const d = [x - eye[0], y - eye[1], -eye[2]] as const;
  const [ca, sa, cp, sp] = [Math.cos(pose.azimuth), Math.sin(pose.azimuth), Math.cos(pose.polar), Math.sin(pose.polar)];
  const depth = -(d[0] * sp * ca + d[1] * sp * sa + d[2] * cp);
  const perPx = (2 * Math.tan(FOV / 2)) / height;
  return {
    x: width / 2 + (-d[0] * sa + d[1] * ca) / depth / perPx + pose.shiftX,
    y: height / 2 - (-d[0] * cp * ca - d[1] * cp * sa + d[2] * sp) / depth / perPx + pose.shiftY,
  };
}

const results = new Map<string, RunResult>();
beforeAll(async () => {
  const engine = await loadEngine();
  const base = specFromSettings(protocol.generator_settings, protocol.development_seed);
  for (const preset of PRESETS) results.set(preset.id, runScenario(engine, withPreset(base, preset), read("filter.conf")));
});

describe("the orbit camera", () => {
  it.each(PANES)("keeps the robot and every estimate in the free part of the $name pane", ({ width, height, insets }) => {
    const lens = lensFor(width, height, insets);
    for (const result of results.values()) {
      const follower = new Follower();
      const { truth } = result.recording;
      for (let t = 0; t <= 60; t += 0.5) {
        const pose = follower.pose({ result, methods: METHODS, lens, ...ANGLE, trailS: 15 }, t);
        const i = Math.round(t * 100);
        for (const track of [truth, ...METHODS.map((id) => result.methods[id].run)]) {
          const at = project(pose, track.px[i]!, track.py[i]!, width, height);
          expect(at.x).toBeGreaterThan(insets.left);
          expect(at.x).toBeLessThan(width - insets.right);
          expect(at.y).toBeGreaterThan(insets.top);
          expect(at.y).toBeLessThan(height - insets.bottom);
        }
      }
    }
  });

  it("draws the robot 56 to 75 px long in the lab while every estimate is within 10 m", () => {
    const { width, height, insets } = PANES[0]!;
    const lens = lensFor(width, height, insets);
    const result = results.get("nominal")!;
    const follower = new Follower();
    const { px, py } = result.recording.truth;
    let checked = 0;
    for (let t = 0; t <= 60; t++) {
      const furthest = (s: number) =>
        Math.max(...METHODS.map((id) => result.methods[id].series.positionErrorM[Math.min(6000, Math.round(s * 100))]!));
      if (furthest(t + 2) > 10) continue;
      const pose = follower.pose({ result, methods: METHODS, lens, ...ANGLE, trailS: 15 }, t);
      const depth = depthOf(pose, [px[t * 100]!, py[t * 100]!, 0]);
      expect(1.95 * pxPerMeterAt(depth, lens)).toBeGreaterThan(56);
      expect(1.95 * pxPerMeterAt(depth, lens)).toBeLessThan(75);
      checked++;
    }
    expect(checked).toBeGreaterThan(20);
  });

  it("moves gently even when an estimate jumps", () => {
    const { width, height, insets } = PANES[0]!;
    const lens = lensFor(width, height, insets);
    const result = results.get("dropout_offset")!;
    const follower = new Follower();
    const at = (t: number) => follower.pose({ result, methods: METHODS, lens, ...ANGLE, trailS: 15 }, t);
    for (let t = 1 / 60; t <= 60; t += 1 / 60) {
      const pose = at(t);
      expect(poseSize(subtractPose(pose, at(t - 1 / 60)), pose.logDistance)).toBeLessThan(0.02);
    }
  });
});
