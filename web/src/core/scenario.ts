import type { GpsOffset, Outage, Preset, ScenarioSpec } from "./contract.ts";
import { DURATION_US } from "./contract.ts";

interface RawProtocol {
  scenarios: {
    id: string;
    label?: string;
    outage_us: number[] | null;
    offsets: { start_us: number; end_us: number; offset_m: number[] }[];
    recovery_windows: { id: string; reference_us: number; observation_end_us: number }[];
  }[];
}

export interface RawSettings {
  gps_noise_std_m: number;
  wheel_noise_std_m_per_s: number;
  gyro_noise_std_rad_per_s: number;
  true_gyro_bias_rad_per_s: number;
}

/** GPS arrives at 5 Hz, so faults start and end on a 0.2 s grid. */
export const GPS_STEP_US = 200_000;

export function parsePresets(protocol: RawProtocol): Preset[] {
  return protocol.scenarios.map((s) => ({
    id: s.id,
    label: s.label ?? s.id,
    outages: s.outage_us ? [{ startUs: s.outage_us[0]!, endUs: s.outage_us[1]! }] : [],
    offsets: s.offsets.map((o) => ({
      startUs: o.start_us,
      endUs: o.end_us,
      dx: o.offset_m[0]!,
      dy: o.offset_m[1]!,
    })),
    recoveryWindows: s.recovery_windows.map((w) => ({
      id: w.id,
      referenceUs: w.reference_us,
      observationEndUs: w.observation_end_us,
    })),
  }));
}

export function specFromSettings(settings: RawSettings, seed: number): ScenarioSpec {
  return {
    seed,
    gpsNoiseStdM: settings.gps_noise_std_m,
    wheelNoiseStdMps: settings.wheel_noise_std_m_per_s,
    gyroNoiseStdRadps: settings.gyro_noise_std_rad_per_s,
    gyroBiasRadps: settings.true_gyro_bias_rad_per_s,
    outages: [],
    offsets: [],
  };
}

export function withPreset(spec: ScenarioSpec, preset: Preset): ScenarioSpec {
  return {
    ...spec,
    outages: preset.outages.map((o) => ({ ...o })),
    offsets: preset.offsets.map((o) => ({ ...o })),
  };
}

/** A published study whose recordings the page's simulator can regenerate. */
export interface Study {
  name: "M2" | "M3";
  /** The report in docs/. */
  report: string;
  seeds: readonly number[];
  /** Every fault schedule the study ran on the track that the page simulates. */
  cases: readonly Preset[];
}

interface RawConsistency {
  stress_seeds: number[];
  scenarios: (RawProtocol["scenarios"][number] & { family: string })[];
}

/**
 * M2 and M3 drove the same track with the same sensor noise and random streams.
 * M3's "weak_start" cases use another path. The later studies drew their truth
 * and noise in other ways, so typing one of their seeds here repeats nothing.
 */
export function parseStudies(
  m2: { evaluation_seeds: number[] } & RawProtocol,
  m3: RawConsistency,
): readonly [m2: Study, m3: Study] {
  const original = m3.scenarios.filter((s) => s.family === "original");
  return [
    { name: "M2", report: "m2_results.md", seeds: m2.evaluation_seeds, cases: parsePresets(m2) },
    { name: "M3", report: "m3_results.md", seeds: m3.stress_seeds, cases: parsePresets({ scenarios: original }) },
  ];
}

function sameFaults(spec: ScenarioSpec, preset: Preset): boolean {
  const key = (outages: Outage[], offsets: GpsOffset[]) =>
    JSON.stringify([
      outages.map((o) => [o.startUs, o.endUs]).sort((a, b) => a[0]! - b[0]!),
      offsets.map((o) => [o.startUs, o.endUs, o.dx, o.dy]).sort((a, b) => a[0]! - b[0]!),
    ]);
  return key(spec.outages, spec.offsets) === key(preset.outages, preset.offsets);
}

/** The preset whose faults match exactly, or null once the user edits them. */
export function matchingPreset(spec: ScenarioSpec, presets: readonly Preset[]): Preset | null {
  return presets.find((p) => sameFaults(spec, p)) ?? null;
}

/**
 * The study that published this exact recording, or null. Those seeds are
 * consumed: a rerun is a reproduction, never new evidence.
 */
export function studyOfRecording(
  spec: ScenarioSpec,
  base: ScenarioSpec,
  studies: readonly Study[],
): Study | null {
  if (
    spec.gpsNoiseStdM !== base.gpsNoiseStdM ||
    spec.wheelNoiseStdMps !== base.wheelNoiseStdMps ||
    spec.gyroNoiseStdRadps !== base.gyroNoiseStdRadps ||
    spec.gyroBiasRadps !== base.gyroBiasRadps
  )
    return null;
  return studies.find((s) => s.seeds.includes(spec.seed) && matchingPreset(spec, s.cases)) ?? null;
}

/** True when the spec regenerates a recording from the published M2 study. */
export function isM2Recording(
  spec: ScenarioSpec,
  base: ScenarioSpec,
  presets: readonly Preset[],
  seeds: readonly number[],
): boolean {
  return studyOfRecording(spec, base, [{ name: "M2", report: "m2_results.md", seeds, cases: presets }]) !== null;
}

const snap = (us: number) =>
  Math.min(DURATION_US, Math.max(0, Math.round(us / GPS_STEP_US) * GPS_STEP_US));

/** Puts edited faults on the GPS grid, inside the recording and in time order. */
export function normalizeSpec(spec: ScenarioSpec): ScenarioSpec {
  const tidy = <T extends Outage>(items: T[]): T[] =>
    items
      .map((item) => ({ ...item, startUs: snap(item.startUs), endUs: snap(item.endUs) }))
      .filter((item) => item.endUs > item.startUs)
      .sort((a, b) => a.startUs - b.startUs);
  return { ...spec, outages: tidy(spec.outages), offsets: tidy(spec.offsets) };
}
