/**
 * Compares the numbers printed in docs/m2_results.md with a rerun of the same 45
 * recordings. Seeds 70001-70003 are consumed, so this checks that the browser
 * reproduces a known result. It is not a new study.
 *
 * Every published number is parsed from the document, never typed here. A
 * sentence or table that can no longer be found is a failure.
 */
import type { MethodId, Preset, RunResult } from "../src/core/contract.ts";
import { GPS_STATUS, METHODS } from "../src/core/contract.ts";
import type { SettlingResult } from "../src/metrics/metrics.ts";
import { gpsReturn, positionSettling } from "../src/metrics/metrics.ts";

export interface Claim {
  group: "rmse" | "gps" | "failure" | "text";
  name: string;
  published: string;
  rerun: string;
}

export interface M2Runs {
  seeds: readonly number[];
  presets: readonly Preset[];
  settling: { limitM: number; dwellUs: number };
  get(seed: number, scenario: string): RunResult;
}

/** Row and column labels used in the document. */
const CASES: readonly [RegExp, string][] = [
  [/^Nominal/, "nominal"],
  [/^Dropout/, "dropout"],
  [/^(Isolated s|S)pikes/, "spikes"],
  [/^Sustained offset/, "offset"],
  [/^Early dropout \+ offset return/, "dropout_offset"],
];
const METHOD_NAMES: Record<string, MethodId> = {
  "Dead reckoning": "dr",
  "Basic EKF": "ekf",
  "Gated EKF": "gated",
};
const WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const word = (n: number) => WORDS[n] ?? String(n);

function table(markdown: string, firstHeader: RegExp): { header: string[]; rows: string[][] } {
  const cells = (line: string) => line.split("|").slice(1, -1).map((cell) => cell.trim());
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => line.startsWith("|") && firstHeader.test(line));
  if (start < 0) throw new Error(`docs/m2_results.md has no table matching ${firstHeader}`);
  const rows: string[][] = [];
  for (let i = start + 2; lines[i]?.startsWith("|"); i++) rows.push(cells(lines[i]));
  return { header: cells(lines[start]), rows };
}

/** Eigenvalues of a symmetric 2x2 matrix, smaller first. */
function eigenvalues(a: number, b: number, c: number): [number, number] {
  const mean = (a + c) / 2;
  const spread = Math.hypot((a - c) / 2, b);
  return [mean - spread, mean + spread];
}

export function publishedClaims(markdown: string, runs: M2Runs): Claim[] {
  const claims: Claim[] = [];
  const { seeds, presets, settling } = runs;
  const method = (seed: number, scenario: string, id: MethodId) => runs.get(seed, scenario).methods[id];
  const each = <T>(scenario: string, id: MethodId, pick: (m: RunResult["methods"]["dr"]) => T) =>
    seeds.map((seed) => pick(method(seed, scenario, id)));
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
  const caseId = (label: string) => {
    const found = CASES.find(([pattern]) => pattern.test(label));
    if (!found) throw new Error(`unknown case in docs/m2_results.md: ${label}`);
    return found[1];
  };
  const settle = (seed: number, scenario: string, id: MethodId): SettlingResult[] => {
    const windows = presets.find((p) => p.id === scenario)?.recoveryWindows ?? [];
    const errors = method(seed, scenario, id).series.positionErrorM;
    return windows.map((window) => positionSettling(errors, window, settling.limitM, settling.dwellUs));
  };
  const settleAll = (scenario: string, id: MethodId) => seeds.flatMap((seed) => settle(seed, scenario, id));
  const countStatus = (results: SettlingResult[], status: string) =>
    results.filter((r) => r.status === status).length;

  // Position RMSE: median [minimum, maximum].
  const rmse = table(markdown, /Case.*Dead reckoning.*Basic EKF.*Gated EKF/);
  if (rmse.rows.length !== presets.length) throw new Error("the published RMSE table is missing cases");
  for (const row of rmse.rows) {
    rmse.header.slice(1).forEach((heading, i) => {
      const values = each(caseId(row[0]), METHOD_NAMES[heading], (m) => m.metrics.positionRmseM).sort((a, b) => a - b);
      const [low, median, high] = values.map((v) => v.toFixed(3));
      claims.push({
        group: "rmse",
        name: `${row[0]}, ${heading}`,
        published: row[i + 1],
        rerun: `${median} [${low}, ${high}]`,
      });
    });
  }

  // Gate decisions pooled over the three seeds.
  const gate = table(markdown, /Injected fixes rejected by gate/);
  if (gate.rows.length !== presets.length) throw new Error("the published GPS table is missing cases");
  for (const row of gate.rows) {
    const metrics = each(caseId(row[0]), "gated", (m) => m.metrics);
    const faultRejected = sum(metrics.map((m) => m.faultRejected));
    const faults = faultRejected + sum(metrics.map((m) => m.faultAccepted));
    const cleanRejected = sum(metrics.map((m) => m.cleanRejected));
    const clean = cleanRejected + sum(metrics.map((m) => m.cleanAccepted));
    const injected = faults ? `${faultRejected} / ${faults}` : "Not applicable (0 injected)";
    claims.push({ group: "gps", name: `${row[0]}, injected`, published: row[1], rerun: injected });
    claims.push({ group: "gps", name: `${row[0]}, clean`, published: row[2], rerun: `${cleanRejected} / ${clean}` });
  }

  // The early dropout failure, seed by seed.
  const failed = "dropout_offset";
  const fixAt = (seed: number, tUs: number) => {
    const { gps } = method(seed, failed, "gated").run;
    const i = gps.tUs.indexOf(tUs);
    if (i < 0) throw new Error(`no GPS decision at ${tUs} us`);
    return { gps, i };
  };
  const inspect = table(markdown, /Seed.*NIS at first clean fix/);
  const offsets = inspect.header[1].match(/\/ (\d+)$/);
  if (inspect.rows.length !== seeds.length || !offsets) throw new Error("the published failure table has changed");
  for (const row of inspect.rows) {
    const seed = Number(row[0]);
    const gated = method(seed, failed, "gated").metrics;
    const { gps, i } = fixAt(seed, 45_000_000);
    const rerun = [
      [`${gated.faultAccepted} / ${gated.faultAccepted + gated.faultRejected}`, `${row[1]} / ${offsets[1]}`],
      [gps.nis[i].toFixed(3), row[2]],
      [gated.finalPositionErrorM.toFixed(3), row[3]],
      [method(seed, failed, "ekf").metrics.finalPositionErrorM.toFixed(3), row[4]],
    ];
    const names = ["offset fixes accepted", "NIS at 45 s", "final gated error m", "final basic error m"];
    rerun.forEach(([value, published], k) => {
      claims.push({ group: "failure", name: `${seed}, ${names[k]}`, published, rerun: value });
    });
  }

  // Sentences. Captured text is compared with the recomputed text, in order.
  const prose = markdown.replace(/\s+/g, " ");
  const sentence = (name: string, pattern: RegExp, values: (string | number)[]) => {
    const found = prose.match(pattern);
    claims.push({
      group: "text",
      name,
      published: found ? found.slice(1).join(", ").toLowerCase() : "sentence not found",
      rerun: values.join(", "),
    });
  };
  const gateWins = (scenario: string, better: boolean) => {
    const wins = seeds.filter((seed) => {
      const gated = method(seed, scenario, "gated").metrics.positionRmseM;
      const basic = method(seed, scenario, "ekf").metrics.positionRmseM;
      return better ? gated < basic : gated > basic;
    });
    return word(wins.length);
  };
  sentence(
    "seeds where the gate lowered RMSE (spikes)",
    /gate reduced RMSE for all (\w+) seeds in the spike and sustained-offset cases/,
    [gateWins("spikes", true)],
  );
  sentence(
    "seeds where the gate lowered RMSE (sustained offset)",
    /gate reduced RMSE for all (\w+) seeds in the spike and sustained-offset cases/,
    [gateWins("offset", true)],
  );
  sentence(
    "seeds where the gate raised RMSE (early dropout, nominal)",
    /worsened it for all (\w+) seeds in the early-dropout\/offset-return case\. In nominal, it was slightly worse in (\w+) of three/,
    [gateWins(failed, false), gateWins("nominal", false)],
  );

  const dropout = settleAll("dropout", "gated");
  const late = seeds.find((_, i) => dropout[i].status === "recovered") ?? 0;
  const lateResult = dropout.find((r) => r.status === "recovered");
  for (const id of ["ekf", "gated"] as const) {
    const results = settleAll("dropout", id);
    const met = results.filter((r) => r.startDelayS !== null).length;
    sentence(`dropout, ${id}: settled, and within limit at return`, /both EKFs met the criterion on all (\w+) seeds\. (\w+) were within the limit/, [
      word(met),
      word(countStatus(results, "within_limit_at_return")),
    ]);
  }
  sentence(
    "dropout: late seed, start delay, confirmation delay",
    /seed (\d+) began its qualifying interval ([\d.]+) s later \(confirmed at delay ([\d.]+) s\)/,
    [late, String(lateResult?.startDelayS), String(lateResult?.confirmationDelayS)],
  );
  sentence("spikes, gated: within limit at return", /the gated EKF was within the limit at all (\w+) return references/, [
    word(countStatus(settleAll("spikes", "gated"), "within_limit_at_return")),
  ]);
  const basicSpikes = settleAll("spikes", "ekf");
  const delays = basicSpikes.filter((r) => r.status === "recovered").map((r) => Number(r.startDelayS));
  sentence(
    "spikes, basic: within limit, recovered, start delays",
    /Basic EKF was within the limit at (\w+) and recovered later at (\w+), with qualifying-start delays ([\d.]+ or [\d.]+) s/,
    [
      word(countStatus(basicSpikes, "within_limit_at_return")),
      word(delays.length),
      [...new Set(delays)].sort((a, b) => a - b).join(" or "),
    ],
  );
  const offsetFinal = each("offset", "ekf", (m) => m.metrics.finalPositionErrorM.toFixed(3));
  sentence(
    "sustained offset, basic: final errors m",
    /Basic EKF never met the criterion.*?final position errors were ([\d.]+), ([\d.]+), and ([\d.]+) m/,
    offsetFinal,
  );
  // The document states these three as "never" or "neither", so expect a zero count.
  const never = (name: string, pattern: RegExp, results: SettlingResult[]) => {
    claims.push({
      group: "text",
      name,
      published: pattern.test(prose) ? `0 of ${results.length} settled` : "sentence not found",
      rerun: `${results.length - countStatus(results, "not_observed")} of ${results.length} settled`,
    });
  };
  never("sustained offset, basic", /Basic EKF never met the criterion/, settleAll("offset", "ekf"));
  never("early dropout, both EKFs", /neither EKF met the criterion during the 15 s/, [
    ...settleAll(failed, "ekf"),
    ...settleAll(failed, "gated"),
  ]);
  const deadReckoning = presets.flatMap((p) => settleAll(p.id, "dr"));
  sentence("dead reckoning windows, none settled", /DR did not meet the criterion in any of its (\d+) return windows/, [
    countStatus(deadReckoning, "not_observed"),
  ]);
  const same = seeds.filter((seed) => {
    const [a, b] = [method(seed, "offset", "gated").run, method(seed, "dropout", "gated").run];
    return (["px", "py", "yaw"] as const).every((key) => a[key].every((value, i) => value === b[key][i]));
  });
  claims.push({
    group: "text",
    name: "sustained offset, gated path equals its dropout path",
    published: /made the gated estimate exactly match its paired dropout result/.test(prose)
      ? `${seeds.length} of ${seeds.length} seeds`
      : "sentence not found",
    rerun: `${same.length} of ${seeds.length} seeds`,
  });

  const window = presets.find((p) => p.id === failed)?.recoveryWindows[0];
  if (!window) throw new Error("the early dropout case has no return window");
  const refused = seeds.map((seed) => {
    const result = runs.get(seed, failed);
    const back = gpsReturn(result.recording, result.methods.gated.run, window);
    return back.cleanRejected === back.cleanSeen ? back.cleanRejected : -1;
  });
  sentence("early dropout, gated: clean fixes rejected per seed", /all three gated runs rejected all (\d+) clean fixes/, [
    ...new Set(refused),
  ]);

  const accepted40 = fixAt(70002, 40_000_000);
  if (accepted40.gps.status[accepted40.i] !== GPS_STATUS.ACCEPTED) throw new Error("70002 rejected the fix at 40 s");
  sentence("70002: NIS of the accepted offset fix at 40 s", /offset fix at 40 s was accepted with NIS ([\d.]+)/, [
    accepted40.gps.nis[accepted40.i].toFixed(3),
  ]);
  const clean = fixAt(70002, 45_000_000);
  const spectrum = ({ gps, i }: ReturnType<typeof fixAt>) =>
    eigenvalues(gps.s00[i], gps.s01[i], gps.s11[i]).map((v) => v.toFixed(3));
  sentence(
    "70002: residual m and S eigenvalues m^2 at 45 s",
    /clean-fix residual was \((-?[\d.]+), (-?[\d.]+)\) m and S eigenvalues were approximately \(([\d.]+), ([\d.]+)\)/,
    [clean.gps.rx[clean.i].toFixed(3), clean.gps.ry[clean.i].toFixed(3), ...spectrum(clean)],
  );
  const drifted = method(70001, failed, "gated");
  sentence("70001: drift m at 39.99 s", /Seed 70001 had already drifted ([\d.]+) m by 39\.99 s/, [
    drifted.series.positionErrorM[3999].toFixed(2),
  ]);
  sentence("70001: estimated gyro bias rad/s at 1.99 s", /At 1\.99 s its estimated bias was (-?[\d.]+) rad\/s/, [
    drifted.run.bias[199].toFixed(6),
  ]);
  sentence("70001: S eigenvalues m^2 at 45 s", /anisotropic, with eigenvalues about \(([\d.]+), ([\d.]+)\)/, [
    ...spectrum(fixAt(70001, 45_000_000)),
  ]);

  const all = seeds.flatMap((seed) => presets.map((p) => runs.get(seed, p.id)));
  const events = sum(all.map((r) => r.recording.sensors.count)) * METHODS.length;
  const episodes = presets.reduce((n, p) => n + p.recoveryWindows.length, 0) * seeds.length * METHODS.length;
  sentence("events replayed, return windows scored", /accounted for ([\d,]+) events and (\d+) recovery episodes/, [
    events.toLocaleString("en-US"),
    episodes,
  ]);
  return claims;
}

export const mismatches = (claims: readonly Claim[]): string[] =>
  claims
    .filter((c) => c.published !== c.rerun)
    .map((c) => `${c.name}: published ${c.published}, rerun ${c.rerun}`);
