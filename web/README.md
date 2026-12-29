# NavTrace Lab

NavTrace Lab is an interactive 3D page for the NavTrace estimator. A simulated
robot drives the project's 60 s test track while the unmodified C++ filter in
`../src`, compiled to WebAssembly (code a browser can execute), replays its
sensor data. You can remove or shift GPS, change the sensor noise and the seed,
and compare dead reckoning, the basic EKF (extended Kalman filter) and the EKF
with a GPS gate. A guided tour shows the M2 failure in which the gate keeps
rejecting good GPS after an outage.

The repository owner asked for this folder on 2026-12-29. The older "no web
app" line in [AGENTS.md](../AGENTS.md) therefore does not cover `web/`; the rest
of that file still applies here. Nothing outside `web/` was changed: the
estimator, its tuning, the protocols and the recorded results are only read.

## Run it

You need a full NavTrace checkout, Node 22.18 or newer, and Bash.

```sh
cd web
npm ci
npm run engine
npm run dev            # prints the local address to open
```

`npm run engine` compiles `../src/ekf.cpp`, `replay.cpp` and `io.cpp` with
[engine/bindings.cpp](engine/bindings.cpp), and writes to the ignored folder
`src/engine/generated/`. It does nothing if its inputs have not changed; add
`-- --force` to compile anyway. If the C++ sources, `filter.conf` or the build
script change later, for example after a pull, `npm run dev` and the builds stop
and ask for this command again. Two pinned tools are looked for first and
installed into the ignored folder `web/.deps/` only if missing:

- **Emscripten 4.0.15**, the C++ to WebAssembly compiler. Any `emcc` of another
  version is skipped. Installing it needs Git, Python 3 and a network connection.
  On x86-64 Linux it downloads about 350 MB and takes about 1.7 GB on disk.
- **Eigen 3.4.0**, the same hash-checked archive that `../CMakeLists.txt` uses.
  A copy unpacked by the native build is reused. Downloading needs `curl`.

Other builds:

```sh
npm run build          # the site, in dist/; serve it over HTTP
npm run preview        # serves dist/ locally
npm run build:single   # dist-single/index.html, one file that opens from disk
```

The built page makes no requests to other sites. Fonts and the compiled filter
are part of the build.

## Check it

| Command | What it checks | Also needs |
|---|---|---|
| `npm run typecheck` | TypeScript types; the builds run this too | nothing |
| `npm test` | simulator, metrics, engine, charts and tour, and every quoted number against its report | the compiled engine |
| `npm run verify` | the browser filter against the native program, and the page's simulator and metrics against the Python tools | the compiled engine, `../build` and `../.venv` |
| `npm run e2e` | a fresh build of the site in Chromium, including one comparison with the native program | the same as `verify`, and Chromium |

For `../build` and `../.venv`, run this from the repository root. The
[project README](../README.md#setup-and-run) has the full setup.

```sh
python3.11 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements-lock.txt
cmake -S . -B build -DCMAKE_BUILD_TYPE=Debug
cmake --build build --parallel 2
```

If Playwright has no Chromium yet, run `npx playwright install chromium` once.

`verify` writes about 150 MB of reference data to the ignored folder
`tests/golden/` and reuses it while the native program and `filter.conf` stay
the same. `npm run verify -- --fresh` makes it again. `npm run verify -- --break`
flips one gate decision on purpose, so it must fail.

GPS decisions and counts must match the native program exactly. Other values
may differ in their last digits, because the native x86-64 build adds numbers
in pairs (SSE2) and uses another math library. `verify` prints those differences
and fails if they pass a fixed limit. A pass means that the browser reproduces
the native program on the tested recordings. It says nothing about whether the
filter is accurate.

## How it works

```text
ScenarioSpec      seed, sensor noise, true gyro bias, GPS faults
    |
    v
simulator         src/sim          page side
    |   \
    |    `-> truth, fault labels ------------.
    v                                        |
SensorLog         sensor rows only           |
    |    + text of scenarios/filter.conf     |
    v                                        |
C++ replay        ../src in wasm, once each  |
    |             for dr, ekf and gated      |
    v                                        |
grid sampling     last row at each 0.01 s    |
    |             step, no interpolation     |
    v                                        v
metrics           src/metrics      estimates against truth
    |
    v
RunResult in the store -> 3D track, charts, timeline, readouts
```

[src/core/contract.ts](src/core/contract.ts) is the shared data format. It
defines every shape in this diagram, with units (meters, seconds, radians,
integer microseconds) and array layouts. Change it only together with the code
on both sides of it. [src/core/pipeline.ts](src/core/pipeline.ts) is the whole
path in one function, and [src/core/app.ts](src/core/app.ts) owns the engine,
the playback clock and the state that all views read.

The simulator reproduces `tools/generate_scenario.py` and NumPy's random
numbers, so a seed gives the same recording here as in Python, up to those last
digits. Each sensor has its own random stream. Editing a GPS fault never changes
the noise on the other readings.

### What the filter is given

The C++ code receives sensor rows (time, sensor, values, variances) and the
unedited text of `../scenarios/filter.conf`. It never receives truth, fault
labels, the true gyro bias or the outage times. `SensorLog` has no field for
them, and neither does the C interface. They stay on the page side, where they
are compared with the finished replay.

The controls change the simulated recording, never the filter tuning. The
simulator reports each sensor's true noise variance with its readings, as the
Python generator does. Raising a noise slider therefore also tells the filter
that the sensor is noisier. The initial state, process noise and gate threshold
always come from `filter.conf`.

## Where things are

| Path | Responsible for |
|---|---|
| `engine/` | build script, C interface around the C++ replay (no estimator math), and the check that stops Vite if the engine is missing or out of date |
| `src/core/` | shared data format, app state, scenario settings read from `../scenarios`, and ellipse math |
| `src/engine/` | moving arrays in and out of wasm, and grid sampling |
| `src/sim/` | true path, random numbers and sensor readings |
| `src/metrics/` | the error, settling and GPS return measures of the Python tools |
| `src/scene/` | 3D stage: track, robot, paths, ellipses, GPS marks and cameras |
| `src/charts/` | error, uncertainty, NIS, heading and gyro bias charts |
| `src/ui/` | page header and routing, controls, timeline, legend, readouts, and the name and color of each path |
| `src/views/` | the five views: Lab, Compare, Guided tour, How it works and Evidence |
| `src/learn/` | the four explainers on the How it works page |
| `src/data/` | quoted results and the tour script, each number with the line it came from |
| `src/styles/` | colors and type in `tokens.css`, shared parts in `components.css`, one file for each module |
| `scripts/` | `verify` and the Python script that makes its reference data |
| `tests/unit/`, `tests/e2e/` | Vitest and Playwright tests |

NIS is the normalized innovation squared: how far a GPS fix lies from the
prediction, measured against the uncertainty the filter expects. The gate
rejects a fix when its NIS is too large. See [docs/model.md](../docs/model.md).

## Live demos and published studies

Every result on the page has one of two sources, and is labelled with it:

- **Live demo**: computed in the browser by the compiled filter. These runs are
  there to explain. They are not evidence.
- **Published study**: quoted from a named report in `../docs` and never
  recomputed. `npm test` opens the reports and fails if a quote no longer
  matches.

Some explainer drawings are computed by the page itself and are marked
"Illustration".

Seeds 70001 to 70003 are the M2 evaluation seeds. They were kept unseen until
that study ran, and its results have since been read. The same seed and
settings give the same recording, so running them here can only reproduce
[docs/m2_results.md](../docs/m2_results.md). It is not new validation. The same
holds for seeds 81001 to 81010 with the M3 fault times and
[docs/m3_results.md](../docs/m3_results.md). `studyOfRecording` in
[src/core/scenario.ts](src/core/scenario.ts) recognises the recordings of both
studies, and `npm test` reruns the M3 ones against the table in that report.
Later studies used up other seeds, listed in [AGENTS.md](../AGENTS.md) and in
each study's report. They used other paths or random streams, so those seeds
give different recordings here. The random seed button stays clear of all of
them.

## Known limits

- Everything is simulated: one fixed 60 s path at constant speed, constant gyro
  bias and no wheel slip. The page cannot show how a real robot would do, or
  that either filter is better in general.
- The ellipses show the filter's own nominal 95% claim. The
  [long outage study](../docs/long_outage_results.md) found that claim too
  confident in one position direction during a 20 s outage.
- GPS faults start and end on the 0.2 s grid of the GPS fixes. Only one offset
  applies at a time.
- The 3D view needs WebGL2. Without it, the charts, controls and timeline still
  work.
- The filter runs on the page's main thread, and all 60 s are replayed after
  each change.
- Settings are not saved. The address stores the view but not the recording.
- The commands above were run on x86-64 Linux with Node 22. macOS and Windows
  were not tried. `verify` skips its explanation of the last-digit differences
  on other systems; its limits still apply.
- The repository's CI workflow does not build or test this folder.

Licenses of the bundled software are in
[THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).
