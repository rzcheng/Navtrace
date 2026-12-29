/**
 * Checks the browser engine against the native C++ binary and the Python tools.
 *
 *   npm run verify                 reuses saved reference data if it is current
 *   npm run verify -- --fresh      makes the reference data again first
 *   npm run verify -- --break      flips one gate decision; must exit with 1
 *
 * Needs the native build and .venv from the README, and "npm run engine".
 * Nothing is written except web/tests/golden, which Git ignores.
 */
import { readFileSync } from "node:fs";
import type { MethodId, RawReplay, RunResult, SensorLog } from "../src/core/contract.ts";
import { GPS_STATUS, METHODS } from "../src/core/contract.ts";
import { runScenario } from "../src/core/pipeline.ts";
import { parsePresets, specFromSettings, withPreset } from "../src/core/scenario.ts";
import { loadEngine } from "../src/engine/engine.ts";
import type { PathSpreads } from "./lib-browser-path.ts";
import { PathComparison } from "./lib-browser-path.ts";
import type { Spread, Spreads } from "./lib-compare.ts";
import { ReplayComparison } from "./lib-compare.ts";
import type { GoldenCase, NativeReplay } from "./lib-golden.ts";
import { loadGolden, readNative, readSensors, readTruth, ROOT, sha256 } from "./lib-golden.ts";
import type { M2Runs } from "./lib-published.ts";
import { mismatches, publishedClaims } from "./lib-published.ts";
import type { ReplayPair } from "./lib-rounding.ts";
import { explainRounding } from "./lib-rounding.ts";

/*
 * Limits on the scaled difference. Section 2 shows that the two builds group
 * and round a few operations differently, about 1e-16 per operation, and that
 * nothing else separates them. The filter carries those differences forward and
 * amplifies them most just after a long outage. The largest differences measured
 * on x86-64 Linux are printed by this script; each limit is the power of ten
 * at least five times above its own measurement. For a covariance, 1e-9 is a
 * billionth of the product of the two standard deviations. GPS decisions, times,
 * counts and settling results get no tolerance at all.
 */
const REPLAY_LIMITS: Record<keyof Spreads, number> = {
  position: 1e-10,
  yaw: 1e-10,
  speed: 1e-13,
  rates: 1e-11,
  covariance: 1e-9,
  residual: 1e-9,
  innovation: 1e-9,
  nis: 1e-9,
  snapshotState: 1e-10,
  snapshotCov: 1e-9,
};
const PATH_LIMITS: Record<keyof PathSpreads, number> = {
  truth: 1e-14,
  readings: 1e-14,
  position: 1e-10,
  covariance: 1e-9,
  nis: 1e-9,
  metrics: 1e-10,
};

const args = process.argv.slice(2);
const unknown = args.filter((a) => a !== "--fresh" && a !== "--break");
if (unknown.length) throw new Error(`unknown option ${unknown.join(" ")}`);

const started = performance.now();
const failures: string[] = [];
const heading = (text: string) => console.log(`\n${text}`);
const report = (found: readonly string[]) => {
  failures.push(...found);
  for (const line of found.slice(0, 12)) console.log(`  FAIL  ${line}`);
  if (found.length > 12) console.log(`  FAIL  and ${found.length - 12} more`);
  if (!found.length) console.log("  ok");
};
const printSpreads = <K extends string>(spreads: Record<K, Spread>, limits: Record<K, number>) => {
  const row = (cells: string[]) => console.log(`  ${cells[0].padEnd(36)}${cells.slice(1).map((c) => c.padEnd(12)).join("")}`);
  row(["quantity", "max abs", "max scaled", "limit", "scaled by"]);
  for (const key of Object.keys(spreads) as K[]) {
    const s = spreads[key];
    row([s.name, s.abs.toExponential(2), s.scaled.toExponential(2), limits[key].toExponential(0), s.scale]);
  }
};

const readText = (path: string) => readFileSync(ROOT + path, "utf8");
const filterConf = readText("scenarios/filter.conf");
const protocol = JSON.parse(readText("scenarios/gps_faults.json"));
const presets = parsePresets(protocol);
const settling = { limitM: protocol.settling.position_limit_m, dwellUs: protocol.settling.dwell_us };
const golden = loadGolden(args.includes("--fresh"));
const engine = await loadEngine();
const cases = golden.cases;

const nativeBuild = Object.fromEntries((golden.build_info ?? "").split("\n").map((line) => line.split("=")));
console.log("NavTrace Lab check: browser estimator against the native binary");
console.log(`  browser  ${engine.info.compiler}, Eigen ${engine.info.eigen}, run in Node ${process.version}`);
console.log(`  native   ${nativeBuild.compiler}, Eigen ${nativeBuild.eigen}, ${nativeBuild.system}, ${nativeBuild.build_type}`);
console.log(`  data     ${cases.length} recordings from the Python generator, ${cases.length * 3} replays`);
for (const [path, hash] of Object.entries(engine.info.sources)) {
  if (sha256(ROOT + path) !== hash) failures.push(`the browser engine was built from another version of ${path}`);
}
report([...failures.splice(0)]);

const flipOneDecision = (raw: RawReplay): RawReplay => {
  const status = raw.gps.status.slice();
  const at = status.length >> 1;
  status[at] = status[at] === GPS_STATUS.ACCEPTED ? GPS_STATUS.REJECTED : GPS_STATUS.ACCEPTED;
  return { ...raw, gps: { ...raw.gps, status } };
};

// ------------------------------------------------------------------ 1

heading("1. Estimator alone: the same Python sensor readings into both builds");
const estimator = new ReplayComparison();
for (const item of cases) {
  const log = readSensors(item);
  for (const method of METHODS) {
    let wasm = engine.replay(method, log, filterConf);
    if (args.includes("--break") && item === cases[0] && method === "gated") wasm = flipOneDecision(wasm);
    estimator.add(`${item.id} ${method}`, readNative(item, method, golden), wasm, log.tUs);
  }
}
printSpreads(estimator.spreads, REPLAY_LIMITS);
console.log(`  ${estimator.decisions} GPS decisions compared, no tolerance on any of them`);
console.log(
  `  closest gated NIS to the threshold: ${estimator.closestToGate.toExponential(2)} away, ` +
    `largest NIS difference: ${estimator.spreads.nis.abs.toExponential(2)}`,
);
report(estimator.failures(REPLAY_LIMITS));

// ------------------------------------------------------------------ 2

heading("2. Where the last-digit differences come from: native builds with suspects removed");
function* pairs(): Generator<ReplayPair> {
  for (const item of cases) {
    const log = readSensors(item);
    for (const method of METHODS) {
      const wasm = engine.replay(method, log, filterConf);
      yield { item, method, native: readNative(item, method, golden), wasm };
    }
  }
}
const rounding = await explainRounding(pairs());
if (rounding.skipped) console.log(`  SKIPPED: ${rounding.skipped}. The limits above still apply.`);
else {
  for (const row of rounding.rows) {
    const share = `${row.different} of ${row.values} values differ from the browser`;
    console.log(`  ${row.label.padEnd(36)}${share}, at most ${row.maxAbs.toExponential(2)}`);
  }
  report(rounding.failures);
}

// ------------------------------------------------------------------ 3

heading("3. Full browser path: seed, simulator, estimator, metrics against Python and native");
const base = specFromSettings(protocol.generator_settings, 0);
const nativeOf = (item: GoldenCase): Record<MethodId, NativeReplay> => ({
  dr: readNative(item, "dr", golden),
  ekf: readNative(item, "ekf", golden),
  gated: readNative(item, "gated", golden),
});
const m2 = new Map<string, RunResult>();
const path = new PathComparison();
let slowestMs = 0;
for (const item of cases) {
  // Study recordings are built the way the page builds them, from the preset.
  const preset = presets.find((p) => p.id === item.scenario) ?? null;
  const spec = preset ? withPreset({ ...base, seed: item.seed }, preset) : item.spec;
  if (JSON.stringify(spec) !== JSON.stringify(item.spec)) {
    path.exactFailures.push(`${item.id}: the page preset does not match the Python settings`);
  }
  const result = runScenario(engine, spec, filterConf);
  slowestMs = Math.max(slowestMs, result.computeMs);
  if (item.consumed_m2_seed) m2.set(`${item.seed} ${item.scenario}`, result);
  path.add(item, result, readTruth(item), readSensors(item), nativeOf(item), preset, settling);
}
printSpreads(path.spreads, PATH_LIMITS);
console.log(`  ${path.decisions} GPS decisions and ${path.episodes} return windows compared exactly`);
console.log(`  slowest recording, all three methods: ${slowestMs.toFixed(0)} ms`);
report(path.failures(PATH_LIMITS));

// ------------------------------------------------------------------ 4

heading("4. docs/m2_results.md against a browser rerun of the same recordings");
console.log("  A reproduction of consumed seeds, not a new study.");
const document = readText("docs/m2_results.md");
const runs: M2Runs = {
  seeds: protocol.evaluation_seeds,
  presets,
  settling,
  get(seed, scenario) {
    const result = m2.get(`${seed} ${scenario}`);
    if (!result) throw new Error(`no rerun for ${seed} ${scenario}`);
    return result;
  },
};
const claims = publishedClaims(document, runs);
const titles = {
  rmse: "Position RMSE m, median [min, max]",
  gps: "Fixes rejected by the gate",
  failure: "Early dropout failure",
  text: "Statements in the text",
};
for (const [group, title] of Object.entries(titles)) {
  console.log(`\n  ${title.padEnd(62)}${"published".padEnd(30)}browser rerun`);
  for (const c of claims.filter((claim) => claim.group === group)) {
    console.log(`  ${c.published === c.rerun ? "  " : "X "}${c.name.padEnd(60)}${c.published.padEnd(30)}${c.rerun}`);
  }
}
const wrong = mismatches(claims);
console.log(`\n  ${claims.length - wrong.length} of ${claims.length} published statements reproduced at printed precision`);
report(wrong);

// ------------------------------------------------------------------ 5

heading("5. Does this script notice mistakes? Each one below must be caught.");
const target = cases.find((c) => c.scenario === "dropout_offset") ?? cases[0];
const targetLog = readSensors(target);
const targetNative = nativeOf(target);
const checkReplay = (raw: RawReplay): string[] => {
  const one = new ReplayComparison();
  one.add(`${target.id} gated`, targetNative.gated, raw, targetLog.tUs);
  return one.failures(REPLAY_LIMITS);
};
const replayGated = (log: SensorLog) => engine.replay("gated", log, filterConf);
const checkPath = (result: RunResult): string[] => {
  const one = new PathComparison();
  const preset = presets.find((p) => p.id === target.scenario) ?? null;
  one.add(target, result, readTruth(target), targetLog, targetNative, preset, settling);
  return one.failures(PATH_LIMITS);
};
const nudged = (values: Float64Array, at: number, by: number) => values.map((v, i) => (i === at ? v + by : v));
const clean = replayGated(targetLog);
const cov = clean.cov ?? new Float64Array();
const mistakes: [string, () => string[]][] = [
  ["one gate decision flipped", () => checkReplay(flipOneDecision(clean))],
  // Event 0 is the first gyro reading, so only the filter's own output can reveal this one.
  ["first gyro reading changed by 1e-6 rad/s", () =>
    checkReplay(replayGated({ ...targetLog, z1: nudged(targetLog.z1, 0, 1e-6) }))],
  ["one yaw covariance changed by 1 part in 10^8", () =>
    checkReplay({ ...clean, cov: nudged(cov, 36 * 5000 + 14, cov[36 * 5000 + 14] * 1e-8) })],
  ["one state value replaced by NaN", () => checkReplay({ ...clean, state: nudged(clean.state, 30_000, NaN) })],
  ["simulator run with the next seed", () =>
    checkPath(runScenario(engine, { ...target.spec, seed: target.seed + 1 }, filterConf))],
  ["one digit changed in the published RMSE table", () => {
    const cell = claims.find((c) => c.group === "rmse")?.published ?? "";
    const altered = cell.replace(/\d(?= \[)/, (digit) => String((Number(digit) + 1) % 10));
    return mismatches(publishedClaims(document.replace(cell, altered), runs));
  }],
];
const missed: string[] = [];
for (const [name, attempt] of mistakes) {
  const found = attempt();
  if (!found.length) missed.push(`not noticed: ${name}`);
  else console.log(`  caught  ${name.padEnd(48)}${found[0]}`);
}
// The same checks must pass again on untouched data.
const leftover = [
  ...checkReplay(replayGated(targetLog)),
  ...checkPath(runScenario(engine, target.spec, filterConf)),
  ...mismatches(publishedClaims(document, runs)),
];
console.log(`  untouched data afterwards: ${leftover.length ? "FAILS" : "passes"}`);
report([...missed, ...leftover]);

const seconds = ((performance.now() - started) / 1000).toFixed(0);
heading(failures.length ? `FAILED: ${failures.length} problems, ${seconds} s` : `All checks passed in ${seconds} s`);
process.exitCode = failures.length ? 1 : 0;
