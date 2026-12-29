import type { GpsFix, Outage, Recording, ScenarioSpec, SensorLog } from "../core/contract.ts";
import { GRID_SIZE, SENSOR } from "../core/contract.ts";
import { NormalStream } from "./random.ts";
import { buildTruth } from "./truth.ts";

/** Wheel at 20 Hz and GPS at 5 Hz, counted in 100 Hz gyro steps. */
const WHEEL_EVERY = 5;
const GPS_EVERY = 20;

/** Half-open: the fault covers startUs but not endUs. */
const covers = (interval: Outage, tUs: number) => interval.startUs <= tUs && tUs < interval.endUs;

function checkSpec(spec: ScenarioSpec): void {
  const stds: [string, number][] = [
    ["GPS noise", spec.gpsNoiseStdM],
    ["Wheel noise", spec.wheelNoiseStdMps],
    ["Gyro noise", spec.gyroNoiseStdRadps],
  ];
  for (const [name, std] of stds) {
    if (!Number.isFinite(std) || std <= 0) throw new Error(`${name} must be a positive number.`);
  }
  if (!Number.isFinite(spec.gyroBiasRadps)) throw new Error("Gyro bias must be a finite number.");
  for (const { dx, dy } of spec.offsets) {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) throw new Error("GPS offsets must be finite numbers.");
  }
}

/**
 * Browser twin of tools/generate_scenario.py plus tools/fault_scenarios.py.
 *
 * Each sensor has its own random stream, and every nominal GPS fix is drawn
 * before faults are applied. Editing a fault therefore never changes the noise
 * on the gyro, the wheel or the other fixes.
 */
export function buildRecording(spec: ScenarioSpec): Recording {
  checkSpec(spec);
  const truth = buildTruth();
  const gyroNoise = new NormalStream(spec.seed, 0);
  const wheelNoise = new NormalStream(spec.seed, 1);
  const gpsNoise = new NormalStream(spec.seed, 2);

  const fixes: GpsFix[] = [];
  let removed = 0;
  for (let i = 0; i < GRID_SIZE; i += GPS_EVERY) {
    const tUs = truth.tUs[i]!;
    let x = truth.px[i]! + spec.gpsNoiseStdM * gpsNoise.standardNormal();
    let y = truth.py[i]! + spec.gpsNoiseStdM * gpsNoise.standardNormal();
    let kind: GpsFix["kind"] = "clean";
    if (spec.outages.some((outage) => covers(outage, tUs))) {
      kind = "removed";
      ++removed;
    } else {
      const offset = spec.offsets.find((o) => covers(o, tUs));
      if (offset) {
        kind = "offset";
        x += offset.dx;
        y += offset.dy;
      }
    }
    fixes.push({ tUs, x, y, kind });
  }

  const wheelCount = Math.floor((GRID_SIZE - 1) / WHEEL_EVERY) + 1;
  const count = GRID_SIZE + wheelCount + fixes.length - removed;
  const sensors: SensorLog = {
    count,
    tUs: new Float64Array(count),
    kind: new Uint8Array(count),
    z1: new Float64Array(count),
    z2: new Float64Array(count),
    r11: new Float64Array(count),
    r12: new Float64Array(count),
    r22: new Float64Array(count),
  };
  let row = 0;
  const push = (tUs: number, kind: number, z1: number, z2: number, r11: number, r22: number) => {
    sensors.tUs[row] = tUs;
    sensors.kind[row] = kind;
    sensors.z1[row] = z1;
    sensors.z2[row] = z2;
    sensors.r11[row] = r11;
    sensors.r22[row] = r22;
    ++row;
  };
  const gyroVar = spec.gyroNoiseStdRadps * spec.gyroNoiseStdRadps;
  const wheelVar = spec.wheelNoiseStdMps * spec.wheelNoiseStdMps;
  const gpsVar = spec.gpsNoiseStdM * spec.gpsNoiseStdM;
  // Same-time order is gyro, wheel, GPS.
  for (let i = 0; i < GRID_SIZE; ++i) {
    const tUs = truth.tUs[i]!;
    const rate = truth.yawRate[i]! + spec.gyroBiasRadps;
    push(tUs, SENSOR.GYRO, rate + spec.gyroNoiseStdRadps * gyroNoise.standardNormal(), 0, gyroVar, 0);
    if (i % WHEEL_EVERY === 0) {
      const speed = truth.speed[i]! + spec.wheelNoiseStdMps * wheelNoise.standardNormal();
      push(tUs, SENSOR.WHEEL, speed, 0, wheelVar, 0);
    }
    if (i % GPS_EVERY === 0) {
      const fix = fixes[i / GPS_EVERY]!;
      if (fix.kind !== "removed") push(tUs, SENSOR.GPS, fix.x, fix.y, gpsVar, gpsVar);
    }
  }
  return { spec, truth, sensors, fixes };
}
