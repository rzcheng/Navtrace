import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { changedInputs } from "../../engine/vite-plugin.ts";
import type { Engine, ScenarioSpec } from "../../src/core/contract.ts";
import { runScenario } from "../../src/core/pipeline.ts";
import { isM2Recording, parseStudies, specFromSettings, studyOfRecording, withPreset } from "../../src/core/scenario.ts";
import { loadEngine } from "../../src/engine/engine.ts";

const ROOT = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), "utf8");
const m2File = JSON.parse(read("scenarios/gps_faults.json"));
const [M2, M3] = parseStudies(m2File, JSON.parse(read("scenarios/consistency.json")));
const BASE = specFromSettings(m2File.generator_settings, m2File.development_seed);

const specOf = (seed: number, study: typeof M2, id: string): ScenarioSpec =>
  withPreset({ ...BASE, seed }, study.cases.find((c) => c.id === id)!);
const nameOf = (spec: ScenarioSpec) => studyOfRecording(spec, BASE, [M2, M3])?.name ?? null;

describe("recognising published recordings", () => {
  it("names the study for each of its seeds and cases", () => {
    expect(M3.cases.map((c) => c.id)).toEqual(["nominal", "early_clean", "early_offset", "late_clean", "late_offset"]);
    for (const study of [M2, M3])
      for (const seed of study.seeds)
        for (const { id } of study.cases) expect(nameOf(specOf(seed, study, id)), `${seed} ${id}`).toBe(study.name);
  });

  it("matches M3's later clean outage when it is picked as the GPS dropout preset", () => {
    expect(nameOf(specOf(81001, M2, "dropout"))).toBe("M3");
  });

  it("does not name a study for a recording it never ran", () => {
    expect(nameOf(BASE)).toBeNull();
    expect(nameOf(specOf(81001, M2, "spikes"))).toBeNull();
    expect(nameOf(specOf(70001, M3, "early_clean"))).toBeNull();
    // Seeds of the matched-model sanity check and the long outage study.
    expect(nameOf(specOf(82001, M3, "nominal"))).toBeNull();
    expect(nameOf(specOf(83001, M3, "early_clean"))).toBeNull();
    for (const key of ["gpsNoiseStdM", "wheelNoiseStdMps", "gyroNoiseStdRadps", "gyroBiasRadps"] as const)
      expect(nameOf({ ...specOf(81001, M3, "nominal"), [key]: BASE[key] * 2 }), key).toBeNull();
  });

  it("keeps the M2 check to M2 seeds", () => {
    const isM2 = (seed: number) => isM2Recording({ ...BASE, seed }, BASE, M2.cases, M2.seeds);
    expect([70001, 81001].map(isM2)).toEqual([true, false]);
  });
});

/** Rounds as the report does: three decimals without the leading zero. */
const shown = (value: number) => value.toFixed(3).replace(/^0/, "");
const spread = (values: number[]) => {
  const v = values.toSorted((a, b) => a - b);
  const middle = (v[(v.length - 1) >> 1]! + v[v.length >> 1]!) / 2;
  return `${shown(middle)} [${shown(v[0]!)},${shown(v.at(-1)!)}]`;
};

describe("M3 stress recordings", () => {
  let engine: Engine;
  beforeAll(async () => {
    engine = await loadEngine();
  });

  it.each([
    ["nominal", "Nominal"],
    ["early_clean", "Early clean return"],
    ["early_offset", "Early offset return"],
    ["late_clean", "Later clean return"],
    ["late_offset", "Later offset return"],
  ])("%s reproduces its row of whole-run RMSE in the report", (id, label) => {
    const runs = M3.seeds.map((seed) => runScenario(engine, specOf(seed, M3, id), read("scenarios/filter.conf")));
    const rmse = (method: "ekf" | "gated") => spread(runs.map((r) => r.methods[method].metrics.positionRmseM));
    expect(read("docs/m3_results.md")).toContain(`| ${label} | ${rmse("ekf")} | ${rmse("gated")} |`);
  });
});

describe("outdated engine check", () => {
  it("lists inputs that changed or disappeared", () => {
    const root = mkdtempSync(join(tmpdir(), "navtrace-stamp-"));
    try {
      const line = (name: string, text: string) => {
        writeFileSync(join(root, name), text);
        return `${createHash("sha256").update(text).digest("hex")}  ${name}`;
      };
      const stamp = [line("a.cpp", "one"), line("b.cpp", "two"), line("c.conf", "three")].join("\n") + "\n";
      expect(changedInputs(stamp, root)).toEqual([]);
      writeFileSync(join(root, "a.cpp"), "one, edited");
      rmSync(join(root, "c.conf"));
      expect(changedInputs(stamp, root)).toEqual(["a.cpp", "c.conf"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("cannot read an empty or older stamp, so the engine counts as outdated", () => {
    expect(changedInputs("", tmpdir())).toBeNull();
    expect(changedInputs(`${"0".repeat(64)} ${"1".repeat(64)} `, tmpdir())).toBeNull();
  });
});
