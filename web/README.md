# NavTrace Lab

An interactive 3D page for the NavTrace estimator. A simulated robot drives the
project's 60 s track while the unmodified C++ filter in `../src`, compiled to
WebAssembly, replays its sensor data in the browser.

Runs on the page are live demos. The published results stay in `../docs` and
are quoted, never recomputed, on the Evidence page. Seeds 70001 to 70003 are
consumed M2 seeds, so running them here only reproduces that study.

## Run it

Needs Node 22.18 or newer. The first engine build downloads Emscripten 4.0.15
and Eigen 3.4.0 into `web/.deps` if they are not installed.

```sh
cd web
npm ci
npm run engine        # compiles ../src/ekf.cpp, replay.cpp and io.cpp
npm run dev           # development server
npm run build         # the site, in dist/
npm run build:single  # one HTML file that opens from disk, in dist-single/
```

## Check it

```sh
npm test              # unit tests, including every quoted result
npm run verify        # browser filter against the native program and Python tools
npx playwright install chromium   # once
npm run e2e           # the built site in Chromium
```

`verify` and one browser test need `build/navtrace_replay` and `.venv` from the
[project setup](../README.md#setup-and-run). The browser and native outputs
differ in their last digits: the native build adds numbers in pairs (SSE2) and
uses another math library. `verify` measures those differences and holds them to
a limit.

## Where things are

| Folder | Contents |
|---|---|
| `engine/` | build script and the small C interface around the C++ replay |
| `src/core/` | shared data format (`contract.ts`), app state and scenario settings |
| `src/sim/`, `src/metrics/` | simulator and error measures, matching the Python tools |
| `src/engine/` | loads the compiled filter and samples its output at 100 Hz |
| `src/scene/` | the 3D track, robot, paths, ellipses and GPS marks |
| `src/charts/`, `src/ui/` | charts, timeline, controls and readouts |
| `src/views/`, `src/learn/` | the five views and the explainers |
| `src/data/` | published results, each stored with the line it is quoted from |

The filter receives only sensor rows and the text of `../scenarios/filter.conf`.
Truth, fault labels, the real gyro bias and outage times stay on the page side.
The page has no controls for filter tuning.

Licenses of bundled software are in `THIRD_PARTY_NOTICES.txt`.
