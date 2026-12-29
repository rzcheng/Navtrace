import { readFileSync } from "node:fs";
import { Mesh, OrthographicCamera, PerspectiveCamera, Vector3 } from "three";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { beforeAll, describe, expect, it } from "vitest";
import type { AppState, MethodId, MethodRun, RunResult } from "../../src/core/contract.ts";
import { GRID_SIZE, GRID_STEP_US } from "../../src/core/contract.ts";
import { CHI2_95_2D, covarianceEllipse } from "../../src/core/ellipse.ts";
import { runScenario } from "../../src/core/pipeline.ts";
import { parsePresets, specFromSettings, withPreset } from "../../src/core/scenario.ts";
import { loadEngine } from "../../src/engine/engine.ts";
import {
  GHOST_MAX_M,
  GHOST_STEP_S,
  createEllipses,
  ellipseAt,
  fillOpacity,
  gpsRows,
  pixelsPerMeter,
  writeOutline,
  writeTicks,
} from "../../src/scene/ellipses.ts";
import type { FrameContext } from "../../src/scene/layer.ts";

const K = Math.sqrt(CHI2_95_2D);
const DEG = Math.PI / 180;

describe("covariance to ellipse", () => {
  it("uses the 95% chi-square value for two dimensions, -2 ln 0.05", () => {
    expect(CHI2_95_2D).toBeCloseTo(-2 * Math.log(0.05), 12);
  });

  it("matches hand-worked eigenvalues", () => {
    // diag(4, 1): standard deviations 2 and 1 along x and y.
    let e = covarianceEllipse(4, 0, 1);
    expect([e.major, e.minor, e.angle]).toEqual([2 * K, K, 0]);
    // diag(1, 9): the long axis is y.
    e = covarianceEllipse(1, 0, 9);
    expect(e.major).toBeCloseTo(3 * K, 12);
    expect(e.minor).toBeCloseTo(K, 12);
    expect(e.angle).toBeCloseTo(90 * DEG, 12);
    // [[2, 1], [1, 2]]: eigenvalue 3 along (1, 1) and 1 along (1, -1).
    e = covarianceEllipse(2, 1, 2);
    expect(e.major).toBeCloseTo(Math.sqrt(3) * K, 12);
    expect(e.minor).toBeCloseTo(K, 12);
    expect(e.angle).toBeCloseTo(45 * DEG, 12);
    // [[5, -2], [-2, 2]]: eigenvalue 6 along (2, -1) and 1 along (1, 2).
    e = covarianceEllipse(5, -2, 2);
    expect(e.major).toBeCloseTo(Math.sqrt(6) * K, 12);
    expect(e.minor).toBeCloseTo(K, 12);
    expect(e.angle).toBeCloseTo(Math.atan2(-1, 2), 12);
  });

  it("scales with the square root of the threshold", () => {
    expect(covarianceEllipse(4, 0, 1, 1)).toEqual({ major: 2, minor: 1, angle: 0 });
  });

  it("handles circles, lines, points and roundoff below zero", () => {
    const circle = covarianceEllipse(0.25, 0, 0.25);
    expect(circle.major).toBe(circle.minor);
    // [[1, 2], [2, 4]] has rank 1: eigenvalue 5 along (1, 2), and 0.
    const line = covarianceEllipse(1, 2, 4);
    expect(line.major).toBeCloseTo(Math.sqrt(5) * K, 12);
    expect(line.minor).toBeCloseTo(0, 6);
    expect(line.angle).toBeCloseTo(Math.atan2(2, 1), 12);
    expect(covarianceEllipse(0, 0, 0)).toEqual({ major: 0, minor: 0, angle: 0 });
    expect(covarianceEllipse(1, 0, -1e-12).minor).toBe(0);
  });
});

// The scene has y up and north at -z, so world y is minus scene z.
const readPoints = (out: Float32Array, from: number, to: number) =>
  Array.from({ length: (to - from) * 2 }, (_, k) => {
    const at = (from * 2 + k) * 3;
    return { x: out[at]!, y: -out[at + 2]! };
  });

describe("outline in the scene", () => {
  const [p00, p01, p11] = [5, -2, 2]; // Determinant 6.
  const pose = { x: 30, y: 12, ellipse: covarianceEllipse(p00, p01, p11) };
  const distance2 = ({ x, y }: { x: number; y: number }) => {
    const [dx, dy] = [x - pose.x, y - pose.y];
    return (p11 * dx * dx - 2 * p01 * dx * dy + p00 * dy * dy) / 6;
  };

  it("puts every solid vertex at the 95% Mahalanobis distance", () => {
    const out = new Float32Array(400 * 6);
    const count = writeOutline(out, 0, pose);
    const points = readPoints(out, 0, count);
    for (const point of points) expect(distance2(point)).toBeCloseTo(CHI2_95_2D, 3);
    // It leans toward the south-east, as the negative covariance says.
    const farthest = points.reduce((a, b) => (Math.hypot(b.x - 30, b.y - 12) > Math.hypot(a.x - 30, a.y - 12) ? b : a));
    expect(Math.sign(farthest.x - 30)).toBe(-Math.sign(farthest.y - 12));
  });

  it("closes the solid outline and paints 70% of a dashed one", () => {
    const length = (dashes: number) => {
      const out = new Float32Array(400 * 6);
      const points = readPoints(out, 0, writeOutline(out, 0, pose, dashes));
      let sum = 0;
      for (let k = 0; k < points.length; k += 2) {
        sum += Math.hypot(points[k + 1]!.x - points[k]!.x, points[k + 1]!.y - points[k]!.y);
      }
      return { sum, first: points[0]!, last: points.at(-1)! };
    };
    const solid = length(0);
    expect(solid.last.x).toBeCloseTo(solid.first.x, 4);
    expect(solid.last.y).toBeCloseTo(solid.first.y, 4);
    expect(length(24).sum / solid.sum).toBeCloseTo(0.7, 3);
    expect(length(96).sum / solid.sum).toBeCloseTo(0.7, 3);
  });

  it("marks four axis ends, and none on a circle or a point", () => {
    const out = new Float32Array(8 * 6);
    expect(writeTicks(out, 0, pose, 0.1)).toBe(4);
    const [inner, outer] = readPoints(out, 0, 1);
    const middle = { x: (inner!.x + outer!.x) / 2, y: (inner!.y + outer!.y) / 2 };
    expect(distance2(middle)).toBeCloseTo(CHI2_95_2D, 3);
    expect(writeTicks(out, 0, { ...pose, ellipse: covarianceEllipse(1, 0, 1) }, 0.1)).toBe(0);
    expect(writeTicks(out, 0, { ...pose, ellipse: covarianceEllipse(0, 0, 0) }, 0.1)).toBe(0);
  });

  it("draws nothing for dashes around a point", () => {
    const out = new Float32Array(400 * 6);
    expect(writeOutline(out, 0, { ...pose, ellipse: covarianceEllipse(0, 0, 0) }, 24)).toBe(0);
  });
});

it("fades the fill as the ellipse grows but never removes it", () => {
  const at = [0.3, 1, 5, 20, 40, 100].map((major) => fillOpacity({ major, minor: 1, angle: 0 }));
  expect(at[0]).toBe(at[1]);
  for (let k = 2; k < 5; k++) expect(at[k]).toBeLessThan(at[k - 1]!);
  expect(at[5]).toBeCloseTo(0.05, 12);
  expect(fillOpacity({ major: 0, minor: 0, angle: 0 })).toBeCloseTo(0.32, 12);
});

it("measures pixels per meter for both camera kinds", () => {
  // 90 degrees tall: 20 m fit in 600 px at a depth of 10 m.
  const perspective = new PerspectiveCamera(90, 1, 0.1, 100);
  perspective.position.set(0, 0, 10);
  perspective.updateMatrixWorld();
  expect(pixelsPerMeter(perspective, 600, new Vector3())).toBeCloseTo(30, 9);
  expect(pixelsPerMeter(perspective, 600, new Vector3(0, 0, 11))).toBe(0);
  const flat = new OrthographicCamera(-20, 20, 20, -20, 0.1, 100);
  flat.position.set(0, 0, 10);
  flat.updateMatrixWorld();
  expect(pixelsPerMeter(flat, 600, new Vector3())).toBeCloseTo(15, 9);
});

describe("with the real estimator", () => {
  let result: RunResult;
  beforeAll(async () => {
    const read = (file: string) => readFileSync(new URL(`../../../scenarios/${file}`, import.meta.url), "utf8");
    const faults = JSON.parse(read("gps_faults.json"));
    const preset = parsePresets(faults).find((p) => p.id === "dropout_offset")!;
    const spec = withPreset(specFromSettings(faults.generator_settings, 70002), preset);
    result = runScenario(await loadEngine(), spec, read("filter.conf"));
  });

  const covAt = (run: MethodRun, k: number) => covarianceEllipse(...([0, 1, 7].map((c) => run.cov![k * 36 + c]!) as [number, number, number]));

  it("matches the grid covariance exactly at every sample time", () => {
    for (const id of ["ekf", "gated"] as const) {
      const { run } = result.methods[id];
      const rows = gpsRows(run);
      for (let k = 0; k < GRID_SIZE; k++) {
        const pose = ellipseAt(run, rows, (k * GRID_STEP_US) / 1e6)!;
        const expected = covAt(run, k);
        if (pose.x !== run.px[k] || pose.y !== run.py[k] || pose.ellipse.major !== expected.major) {
          throw new Error(`${id} differs at grid sample ${k}`);
        }
      }
    }
  });

  it("holds the prediction until a fix lands, then jumps", () => {
    const { run } = result.methods.gated;
    const rows = gpsRows(run);
    // GPS returns at 40 s. One microsecond earlier the outage ellipse stands.
    const before = ellipseAt(run, rows, 39.999999)!;
    const after = ellipseAt(run, rows, 40)!;
    const lastOutage = covAt(run, 3999);
    expect(Math.abs(before.ellipse.major / lastOutage.major - 1)).toBeLessThan(0.01);
    expect(after.ellipse.major).toBe(covAt(run, 4000).major);
    expect(after.ellipse.major).toBeLessThan(0.1 * before.ellipse.major);
    // Without a fix on the next sample the midpoint is a plain blend.
    const middle = ellipseAt(run, rows, 30.005)!;
    expect(middle.x).toBeCloseTo((run.px[3000]! + run.px[3001]!) / 2, 9);
  });

  it("gives dead reckoning no ellipse", () => {
    const { run } = result.methods.dr;
    expect(ellipseAt(run, gpsRows(run), 10)).toBeNull();
  });

  const frameAt = (timeS: number, patch: Partial<AppState> = {}): FrameContext => {
    const camera = new PerspectiveCamera(42, 1.6, 0.1, 1000);
    camera.position.set(30, 100, 60);
    camera.lookAt(30, 0, -20);
    const visible = { truth: true, dr: true, ekf: true, gated: true };
    const state = { showEllipses: true, visible, ...patch } as AppState;
    return { state, timeS, index: Math.floor(timeS * 100), dt: 0, camera, width: 960, height: 600, insets: { left: 0, right: 0, top: 0, bottom: 0 } };
  };

  it("turns the fill to match the outline in scene coordinates", () => {
    const layer = createEllipses({ methods: ["dr", "ekf", "gated"] });
    layer.setResult(result);
    layer.update(frameAt(39.9));
    layer.object.updateMatrixWorld(true);
    const { run } = result.methods.ekf;
    const [a, b, d] = [0, 1, 7].map((c) => run.cov![3990 * 36 + c]!) as [number, number, number];
    const fill = layer.object.getObjectByName("ellipse-ekf")!.getObjectByName("fill") as Mesh;
    const rim = fill.geometry.getAttribute("position");
    const point = new Vector3();
    // Vertex 0 is the disc center.
    for (let k = 1; k < rim.count; k++) {
      point.fromBufferAttribute(rim, k).applyMatrix4(fill.matrixWorld);
      const [dx, dy] = [point.x - run.px[3990]!, -point.z - run.py[3990]!];
      const m2 = (d * dx * dx - 2 * b * dx * dy + a * dy * dy) / (a * d - b * b);
      expect(m2 / CHI2_95_2D).toBeCloseTo(1, 4);
    }
    layer.dispose();
  });

  it("follows the method list and the visibility switches", () => {
    const shown = (methods: MethodId[], patch?: Partial<AppState>) => {
      const layer = createEllipses({ methods });
      layer.update(frameAt(10, patch)); // No result yet: must not throw.
      const early = layer.object.children.filter((c) => c.visible).length;
      layer.setResult(result);
      layer.update(frameAt(10, patch));
      const names = layer.object.children.filter((c) => c.visible).map((c) => c.name);
      layer.setResult(null);
      const late = layer.object.children.filter((c) => c.visible).length;
      layer.dispose();
      expect([early, late]).toEqual([0, 0]);
      return names;
    };
    expect(shown(["dr", "ekf", "gated"])).toEqual(["ellipse-ekf", "ellipse-gated"]);
    expect(shown(["dr"])).toEqual([]);
    expect(shown(["gated"])).toEqual(["ellipse-gated"]);
    expect(shown(["dr", "ekf", "gated"], { showEllipses: false })).toEqual([]);
    const visible = { truth: true, dr: true, ekf: false, gated: true };
    expect(shown(["dr", "ekf", "gated"], { visible })).toEqual(["ellipse-gated"]);
  });

  it("leaves a past ellipse every 5 s unless it is too long, never a future one", () => {
    const layer = createEllipses({ methods: ["ekf"] });
    layer.setResult(result);
    const part = layer.object.children[0]!;
    const ghosts = part.children.find((c) => c instanceof LineSegments2) as LineSegments2;
    const count = (timeS: number) => {
      layer.update(frameAt(timeS));
      return ghosts.geometry.instanceCount;
    };
    const { run } = result.methods.ekf;
    const one = count(GHOST_STEP_S);
    expect(one).toBeGreaterThan(0);
    expect(count(0)).toBe(0);
    // The run's own covariance says which marks are short enough to keep.
    let kept = 0;
    let marks = 0;
    for (let t = GHOST_STEP_S; t <= 60; t += GHOST_STEP_S) {
      expect(count(t - 0.01), `just before ${t} s`).toBe(kept * one);
      marks++;
      if (covAt(run, (t * 1e6) / GRID_STEP_US).major <= GHOST_MAX_M) kept++;
      expect(count(t), `at ${t} s`).toBe(kept * one);
    }
    expect(marks).toBe(12);
    // The GPS outage in this run must exercise both sides of the limit.
    expect(kept).toBeGreaterThan(1);
    expect(kept).toBeLessThan(marks);
    // Scrubbing back takes later ones away again.
    expect(count(GHOST_STEP_S)).toBe(one);
    layer.dispose();
  });
});
