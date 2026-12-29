"""Write reference data for checking the browser code against the real tools.

Run from the repository root:

    PYTHONPATH="$PWD" .venv/bin/python web/scripts/make-golden.py

Everything comes from code outside web/, used read-only: the Python generator
makes each recording, build/navtrace_replay runs each method, and the Python
evaluators compute the metrics. Seeds 70001-70003 are consumed M2 seeds, so
these runs only reproduce known recordings. They are not new validation.

Output: web/tests/golden/ (ignored by Git, about 150 MB, replaced each run)

  index.json                  written last, so it exists only if all runs passed
  <case>/truth.bin            [6001, 6]
  <case>/sensors.bin          [events, 7]
  <case>/<method>-state.bin   [events, 6]    one row per sensor event
  <case>/<method>-cov.bin     [events, 36]   row major, ekf and gated only
  <case>/<method>-gps.bin     [fixes, 98]    one row per fix that was sent

Every .bin file is raw little-endian float64, row major, with no header. In
node, on a little-endian machine, copy it so it is 8-byte aligned:

  const file = readFileSync(path);
  const values = new Float64Array(new Uint8Array(file).buffer);

Values are parsed from CSV text that holds enough digits to restore each double
exactly. NaN marks a field the binary left empty (dead reckoning has no
covariance or gate values; since_accepted_s is empty before the first accepted
fix). Codes: sensor 0 gyro, 1 wheel, 2 GPS; status 0 ignored, 1 accepted,
2 rejected. These match web/src/core/contract.ts.

index.json:

  numpy, generator, binary_sha256, filter_sha256, build_info
  columns   column names, in order, for truth, sensors, state, cov and gps
  methods   ["dr", "ekf", "gated"]
  cases[]   id        folder name, e.g. "20260921-dropout" or "custom-1"
            seed, scenario, consumed_m2_seed
            spec      a ScenarioSpec from contract.ts, ready for buildRecording
            events, gps_fixes   row counts of sensors.bin and *-gps.bin
            annotation          the Python fault record (corrupted and removed
                                GPS times, recovery windows); never replayed
            methods.<method>    counts    {accepted, rejected, ignored} printed
                                          by the binary
                                metrics   tools.fault_metrics.evaluate_case
                                episodes  settling and GPS return per window
"""
import csv
import hashlib
import json
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
sys.dont_write_bytecode = True  # Importing tools must not write caches there.

from tools.fault_metrics import evaluate_case  # noqa: E402
from tools.fault_scenarios import apply_faults, validate_protocol  # noqa: E402
from tools.generate_scenario import SENSOR_HEADER, generate, write_csv  # noqa: E402

GOLDEN = ROOT / "web/tests/golden"
BINARY = ROOT / "build/navtrace_replay"
FILTER = ROOT / "scenarios/filter.conf"
PROTOCOL = json.loads((ROOT / "scenarios/gps_faults.json").read_text())
METHODS = ("dr", "ekf", "gated")
SENSORS = {"gyro": 0, "wheel": 1, "gps": 2}
STATUS = {"ignored": 0, "accepted": 1, "rejected": 2}
WORKERS = 3

STATE = ["px_m", "py_m", "yaw_rad", "speed_m_per_s", "yaw_rate_rad_per_s", "gyro_bias_rad_per_s"]
COV = [f"p{i}{j}" for i in range(6) for j in range(6)]
TRUTH = ["timestamp_us", "px_m", "py_m", "yaw_rad", "speed_m_per_s", "yaw_rate_rad_per_s"]
GPS = (["timestamp_us", "status", "z0", "z1", "residual_x_m", "residual_y_m", "s00", "s01", "s11",
        "nis", "threshold", "since_accepted_s", "rejection_duration_s"]
       + [f"pre_x{i}" for i in range(6)] + [f"post_x{i}" for i in range(6)]
       + [f"pre_{name}" for name in COV] + [f"post_{name}" for name in COV] + ["since_available_s"])

# Settings far from the study, to reach code the five published presets miss:
# several outages and offsets, an offset hidden by an outage, two overlapping
# offsets, seed 0, and a seed that needs two 32-bit words.
CUSTOM = [
    {"id": "custom-1", "seed": 0,
     "settings": {"gps_noise_std_m": 1.7, "wheel_noise_std_m_per_s": 0.21,
                  "gyro_noise_std_rad_per_s": 0.031, "true_gyro_bias_rad_per_s": -0.0425},
     "outages": [[0, 1_000_000], [14_200_000, 23_800_000], [50_000_000, 60_000_000]],
     "offsets": [(9_000_000, 9_200_000, [-31.5, 0.25]), (22_000_000, 26_000_000, [3.3, 7.1])]},
    {"id": "custom-2", "seed": 987_654_321_012_345,
     "settings": {"gps_noise_std_m": 0.13, "wheel_noise_std_m_per_s": 0.007,
                  "gyro_noise_std_rad_per_s": 0.0011, "true_gyro_bias_rad_per_s": 0.07},
     "outages": [[5_000_000, 5_200_000], [30_400_000, 41_000_000]],
     "offsets": [(10_000_000, 18_000_000, [1.1, -2.7]), (16_000_000, 20_000_000, [-4.0, 9.9]),
                 (59_800_000, 60_000_000, [20.0, 20.0])]},
]


def inside_golden(path):
    """Refuse any path that is not strictly inside web/tests/golden."""
    resolved = Path(path).resolve()
    if GOLDEN.is_symlink() or GOLDEN.resolve() != GOLDEN or GOLDEN not in resolved.parents:
        raise RuntimeError(f"refusing to touch {resolved}: outside {GOLDEN}")
    return resolved


def list_cases():
    cases = []
    for seed in (PROTOCOL["development_seed"], *PROTOCOL["evaluation_seeds"]):
        for scenario in PROTOCOL["scenarios"]:
            cases.append({
                "id": f"{seed}-{scenario['id']}", "seed": seed, "scenario": scenario["id"], "settings": {},
                "outages": [scenario["outage_us"]] if scenario["outage_us"] else [],
                "offsets": [(o["start_us"], o["end_us"], o["offset_m"]) for o in scenario["offsets"]],
                "recovery_windows": scenario["recovery_windows"]})
    for custom in CUSTOM:
        cases.append({**custom, "scenario": custom["id"], "recovery_windows": []})
    return cases


def fault_rows(rows, case):
    """Apply every fault with the study's own apply_faults.

    It takes one outage, so extra outages are separate passes made first. That
    keeps its rule that an outage wins over an offset.
    """
    removed = []
    for outage in case["outages"][:-1]:
        rows, note = apply_faults(rows, {"outage_us": outage, "offsets": [], "recovery_windows": []})
        removed += note["removed_gps_timestamps_us"]
    rows, annotation = apply_faults(rows, {
        "outage_us": case["outages"][-1] if case["outages"] else None,
        "offsets": [{"start_us": a, "end_us": b, "offset_m": d} for a, b, d in case["offsets"]],
        "recovery_windows": case["recovery_windows"]})
    annotation["removed_gps_timestamps_us"] = sorted(removed + annotation["removed_gps_timestamps_us"])
    return rows, annotation


def read_table(path, columns, codes=None):
    """Read named CSV columns as float64; empty text becomes NaN."""
    with path.open(newline="") as file:
        reader = csv.reader(file)
        header = next(reader)
        picks = [header.index(name) for name in columns]
        coded = [columns.index(codes[0])] if codes else []
        rows = []
        for record in reader:
            row = [record[i] for i in picks]
            for i in coded:
                row[i] = codes[1][row[i]]
            rows.append([float(value) if value != "" else np.nan for value in row])
    return np.array(rows, dtype="<f8").reshape(len(rows), len(columns))


def save(path, table):
    inside_golden(path).write_bytes(np.ascontiguousarray(table, dtype="<f8").tobytes())


def run_case(case):
    out = inside_golden(GOLDEN / case["id"])
    work = inside_golden(GOLDEN / f".work-{case['id']}")
    out.mkdir()
    work.mkdir()
    settings = {**PROTOCOL["generator_settings"], **case["settings"], "seed": case["seed"]}
    base = generate(work / "inputs/base", settings, seed_role="browser check")
    with (base / "nominal.csv").open(newline="") as file:
        nominal = list(csv.reader(file))[1:]
    rows, annotation = fault_rows(nominal, case)
    sensors_path = work / f"inputs/{case['scenario']}.csv"
    write_csv(sensors_path, SENSOR_HEADER, rows)
    sensors = read_table(sensors_path, SENSOR_HEADER, ("sensor", SENSORS))
    save(out / "truth.bin", read_table(base / "truth.csv", TRUTH))
    save(out / "sensors.bin", sensors)

    # evaluate_case accepts one outage, used only for its outage-window metrics.
    scenario = {"id": case["scenario"], "outage_us": case["outages"][0] if len(case["outages"]) == 1 else None}
    protocol = {**PROTOCOL, "generator_settings": settings}
    methods = {}
    for method in METHODS:
        estimate = work / f"{case['scenario']}-{method}.csv"
        diagnostics = work / f"{case['scenario']}-{method}-gps.csv"
        done = subprocess.run([str(BINARY), str(sensors_path), str(FILTER), method, str(estimate), str(diagnostics)],
                              check=True, capture_output=True, text=True)
        counts = {name: int(re.search(rf"{name}=(\d+)", done.stdout).group(1)) for name in STATUS}
        table = read_table(estimate, STATE + (COV if method != "dr" else []))
        if len(table) != len(sensors):
            raise RuntimeError(f"{case['id']} {method}: expected one output row per event")
        save(out / f"{method}-state.bin", table[:, :6])
        if method != "dr":
            save(out / f"{method}-cov.bin", table[:, 6:])
        save(out / f"{method}-gps.bin", read_table(diagnostics, GPS, ("status", STATUS)))
        metrics, episodes, _ = evaluate_case(work, scenario, method, protocol, case["seed"], annotation)
        methods[method] = {"counts": counts, "metrics": metrics, "episodes": episodes}
    shutil.rmtree(inside_golden(work))
    return {
        "id": case["id"], "seed": case["seed"], "scenario": case["scenario"],
        "consumed_m2_seed": case["seed"] in PROTOCOL["evaluation_seeds"],
        "spec": {
            "seed": case["seed"], "gpsNoiseStdM": settings["gps_noise_std_m"],
            "wheelNoiseStdMps": settings["wheel_noise_std_m_per_s"],
            "gyroNoiseStdRadps": settings["gyro_noise_std_rad_per_s"],
            "gyroBiasRadps": settings["true_gyro_bias_rad_per_s"],
            "outages": [{"startUs": a, "endUs": b} for a, b in case["outages"]],
            "offsets": [{"startUs": a, "endUs": b, "dx": d[0], "dy": d[1]} for a, b, d in case["offsets"]]},
        "events": len(sensors), "gps_fixes": len(annotation["gps_timestamps_us"]),
        "annotation": annotation, "methods": methods}


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    started = time.monotonic()
    validate_protocol(PROTOCOL)
    if not BINARY.exists():
        raise SystemExit(f"missing {BINARY}; build it as described in README.md")
    if sha256(FILTER) != PROTOCOL["frozen_filter_sha256"]:
        raise SystemExit("scenarios/filter.conf does not match the frozen M2 hash")
    inside_golden(GOLDEN / "index.json")  # Stops here if the folder is a link.
    GOLDEN.mkdir(parents=True, exist_ok=True)
    for child in GOLDEN.iterdir():
        # Resolving through a link could leave the folder, so links are only unlinked.
        if child.is_symlink() or child.is_file():
            child.unlink()
        else:
            shutil.rmtree(inside_golden(child))
    cases = list_cases()
    with ProcessPoolExecutor(WORKERS) as pool:
        records = list(pool.map(run_case, cases))
    build_info = ROOT / "build/build_info.txt"
    index = {
        "numpy": np.__version__, "generator": "tools/generate_scenario.py and tools/fault_scenarios.py",
        "binary_sha256": sha256(BINARY), "filter_sha256": sha256(FILTER),
        "build_info": build_info.read_text() if build_info.exists() else None,
        "columns": {"truth": TRUTH, "sensors": SENSOR_HEADER, "state": STATE, "cov": COV, "gps": GPS},
        "methods": list(METHODS), "cases": records}
    inside_golden(GOLDEN / "index.json").write_text(json.dumps(index, indent=1, allow_nan=False) + "\n")
    size = sum(f.stat().st_size for f in GOLDEN.rglob("*") if f.is_file()) / 1e6
    print(f"{len(records)} cases, {len(records) * len(METHODS)} replays, {size:.0f} MB, "
          f"{time.monotonic() - started:.0f} s in {GOLDEN}")


if __name__ == "__main__":
    main()
