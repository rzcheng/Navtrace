/** Reads the repository's own settings files, so nothing is retyped here. */
import filterConf from "../../../scenarios/filter.conf?raw";
import notices from "../../THIRD_PARTY_NOTICES.txt?raw";
import faults from "../../../scenarios/gps_faults.json";
import consistency from "../../../scenarios/consistency.json";
import development from "../../../scenarios/development.json";
import type { ScenarioSpec } from "./contract.ts";
import type { Study } from "./scenario.ts";
import { parsePresets, parseStudies, specFromSettings, studyOfRecording } from "./scenario.ts";

/** Licenses of the bundled code, shown on the Evidence page of every build. */
export const NOTICES: string = notices;
export const FILTER_CONF: string = filterConf;
export const PRESETS = parsePresets(faults);
export const DEVELOPMENT_SEED: number = development.seed;
export const M2_SEEDS: readonly number[] = faults.evaluation_seeds;
export const SETTLING = {
  limitM: faults.settling.position_limit_m,
  dwellUs: faults.settling.dwell_us,
};
export const DEFAULT_SPEC = specFromSettings(faults.generator_settings, development.seed);

const STUDIES = parseStudies(faults, consistency);
/** The study that published the recording this spec regenerates, or null. */
export const publishedStudy = (spec: ScenarioSpec): Study | null =>
  studyOfRecording(spec, DEFAULT_SPEC, STUDIES);
