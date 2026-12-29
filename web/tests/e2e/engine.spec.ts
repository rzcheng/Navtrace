/** The browser runs the real C++ filter and gets the native binary's results. */
import type { MethodId, MethodMetrics } from "../../src/core/contract.ts";
import type { GoldenMetrics } from "../../scripts/lib-golden.ts";
import { loadGolden, readNative, sha256, ROOT } from "../../scripts/lib-golden.ts";
import { expect, test } from "./lab-page.ts";

const METHODS: readonly MethodId[] = ["dr", "ekf", "gated"];
const TOLERANCE = 1e-6;
const ERRORS: readonly [keyof MethodMetrics, keyof GoldenMetrics][] = [
  ["positionRmseM", "position_rmse_m"],
  ["maxPositionErrorM", "maximum_position_error_m"],
  ["finalPositionErrorM", "final_position_error_m"],
  ["headingRmseRad", "heading_rmse_rad"],
];
const COUNTS: readonly [keyof MethodMetrics, keyof GoldenMetrics][] = [
  ["cleanAccepted", "clean_gps_accepted"],
  ["cleanRejected", "clean_gps_rejected"],
  ["faultAccepted", "fault_gps_accepted"],
  ["faultRejected", "fault_gps_rejected"],
];

test("the engine is the compiled C++ filter, built from the current sources", async ({ lab }) => {
  await lab.open();
  const info = await lab.page.evaluate(() => window.navtraceLab!.engine!.info);
  expect(info.kind).toBe("wasm");
  expect(info.sources).toHaveProperty(["src/ekf.cpp"]);
  for (const [path, hash] of Object.entries(info.sources)) {
    expect(hash, path).toBe(sha256(`${ROOT}${path}`));
  }
});

test("M2 seed 70002 with an early dropout and offset return matches the native run", async ({ lab }) => {
  test.setTimeout(180_000);
  const golden = loadGolden(false);
  const item = golden.cases.find((c) => c.id === "70002-dropout_offset")!;
  expect(item).toBeDefined();

  // Through the page's own controls, as a visitor would.
  await lab.open();
  await lab.controls.getByLabel("Scenario").selectOption("dropout_offset");
  await lab.openSection("Seed");
  await lab.controls.getByRole("button", { name: "70002" }).click();
  await lab.settled();
  expect(await lab.spec()).toEqual(item.spec);
  await expect(lab.controls).toContainText("Reproduction of a recording from the M2 study, not new evidence.");

  const metrics = await lab.metrics();
  for (const method of METHODS) {
    const native = item.methods[method].metrics;
    for (const [ours, theirs] of ERRORS) {
      expect(Math.abs(metrics[method][ours] - native[theirs]), `${method} ${ours}`).toBeLessThanOrEqual(TOLERANCE);
    }
    for (const [ours, theirs] of COUNTS) expect(metrics[method][ours], `${method} ${ours}`).toBe(native[theirs]);
    expect(metrics[method].ignored).toBe(native.clean_gps_ignored + native.fault_gps_ignored);
  }

  const { gps, fixes } = await lab.page.evaluate(() => {
    const { recording, methods } = window.navtraceLab!.store.get().result!;
    const { tUs, status, nis } = methods.gated.run.gps;
    return { gps: { tUs: [...tUs], status: [...status], nis: [...nis] }, fixes: recording.fixes };
  });
  const native = readNative(item, "gated", golden).gps;
  expect(gps.tUs).toEqual([...native.tUs]);
  expect(gps.status).toEqual([...native.status]);
  const nisGap = Math.max(...gps.nis.map((v, i) => Math.abs(v - native.nis[i]!) / Math.max(1, native.nis[i]!)));
  expect(nisGap).toBeLessThanOrEqual(TOLERANCE);

  // The failure itself: every good fix from 45 s to the end is thrown away.
  const clean = new Set(fixes.filter((fix) => fix.kind === "clean").map((fix) => fix.tUs));
  let longest: number[] = [];
  let current: number[] = [];
  gps.tUs.forEach((tUs, i) => {
    current = clean.has(tUs) && gps.status[i] === 2 ? [...current, tUs] : [];
    if (current.length > longest.length) longest = current;
  });
  expect(longest).toHaveLength(76);
  expect(longest[0]).toBe(45_000_000);
  expect(longest.at(-1)).toBe(60_000_000);
});
