/**
 * Finds out why the browser and native outputs differ in their last digits, by
 * removing suspected causes from a native build one at a time.
 *
 * Two things differ between the builds. On x86-64, Eigen adds and multiplies
 * in pairs (SSE2), which groups sums differently from the scalar wasm code. And
 * the system math library rounds some sines and cosines differently from musl,
 * the library Emscripten uses. If those are the only causes, a native build
 * without both must match the browser output in every bit.
 *
 * The estimator sources are compiled unchanged, into a temporary folder.
 */
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { MethodId, RawReplay } from "../src/core/contract.ts";
import { METHODS } from "../src/core/contract.ts";
import type { GoldenCase, NativeReplay } from "./lib-golden.ts";
import { ROOT, sensorsPath } from "./lib-golden.ts";

const run = promisify(execFile);

/** Reads one sensors.bin, calls the same C interface as the page, writes raw doubles. */
const HARNESS = `
#include <cstdint>
#include <fstream>
#include <iostream>
#include <iterator>
#include <string>
#include <vector>
extern "C" int navtrace_run(int, const char*, int, const double*, const std::uint8_t*, const double*,
  const double*, const double*, const double*, const double*, double*, double*, double*, std::int32_t*);
extern "C" const char* navtrace_error();
extern "C" int navtrace_gps_columns();
int main(int, char** argv) {
  std::ifstream sensors(argv[1], std::ios::binary), config(argv[2]);
  const std::string bytes((std::istreambuf_iterator<char>(sensors)), {});
  const std::string text((std::istreambuf_iterator<char>(config)), {});
  const int method = std::stoi(argv[3]);
  const std::size_t n = bytes.size() / 56;
  std::vector<double> table(n * 7);
  bytes.copy(reinterpret_cast<char*>(table.data()), n * 56);
  std::vector<double> column[7];
  std::vector<std::uint8_t> kind;
  std::size_t fixes = 0;
  for (std::size_t i = 0; i < n; ++i) {
    for (std::size_t j = 0; j < 7; ++j) column[j].push_back(table[i * 7 + j]);
    kind.push_back(static_cast<std::uint8_t>(table[i * 7 + 1]));
    fixes += kind.back() == 2;
  }
  std::vector<double> state(n * 6), cov(method ? n * 36 : 0);
  std::vector<double> gps(fixes * static_cast<std::size_t>(navtrace_gps_columns()));
  std::int32_t totals[3];
  if (navtrace_run(method, text.c_str(), static_cast<int>(n), column[0].data(), kind.data(), column[2].data(),
        column[3].data(), column[4].data(), column[5].data(), column[6].data(), state.data(),
        method ? cov.data() : nullptr, gps.data(), totals)) {
    std::cerr << navtrace_error() << '\\n';
    return 1;
  }
  for (const auto* values : {&state, &cov})
    std::cout.write(reinterpret_cast<const char*>(values->data()), static_cast<std::streamsize>(values->size() * 8));
}
`;

/** glibc's math.h already declares these internal names with other types. */
const RENAMED = ["__sin", "__cos", "__tan", "__sinl", "__cosl", "__tanl"];
const MUSL_FILES = ["sin", "cos", "__sin", "__cos", "__rem_pio2", "__rem_pio2_large"];

const VARIANTS = [
  { id: "shipped", label: "native build as shipped", scalar: false, musl: false },
  { id: "musl", label: "native, musl sine and cosine", scalar: false, musl: true },
  { id: "scalar", label: "native, Eigen without SSE2", scalar: true, musl: false },
  { id: "both", label: "native, both changes", scalar: true, musl: true },
] as const;

export interface RoundingRow {
  label: string;
  /** Against the wasm output: state and covariance values that differ in any bit. */
  different: number;
  values: number;
  maxAbs: number;
}

export interface RoundingResult {
  skipped: string | null;
  rows: RoundingRow[];
  failures: string[];
}

function findEmscriptenMusl(): string | null {
  let onPath = "";
  try {
    onPath = dirname(execFileSync("which", ["emcc"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
  } catch {
    // Not on PATH; try the places engine/build.sh uses.
  }
  const emsdk = process.env.EMSDK;
  const folders = [
    onPath,
    emsdk ? `${emsdk}/upstream/emscripten` : "",
    "/opt/toolchains/emsdk/upstream/emscripten",
    `${ROOT}web/.deps/emsdk/upstream/emscripten`,
  ];
  const found = folders.filter(Boolean).map((folder) => `${folder}/system/lib/libc/musl`);
  return found.find((folder) => existsSync(`${folder}/src/math/sin.c`)) ?? null;
}

function findEigen(): string | null {
  const folders = [`${ROOT}build/_deps/eigen-src`, `${ROOT}.deps/eigen-src`, `${ROOT}web/.deps/eigen-3.4.0`];
  return folders.find((folder) => existsSync(`${folder}/Eigen/Core`)) ?? null;
}

async function build(work: string, musl: string, eigen: string): Promise<void> {
  writeFileSync(join(work, "main.cpp"), HARNESS);
  const objects = await Promise.all(
    MUSL_FILES.map(async (name) => {
      const wrapper = join(work, `musl-${name}.c`);
      const object = join(work, `musl-${name}.o`);
      const renames = RENAMED.map((old) => `#define ${old} musl${old}\n`).join("");
      writeFileSync(
        wrapper,
        `#include <math.h>\n#include <stdint.h>\n#define hidden __attribute__((visibility("hidden")))\n` +
          `${renames}#include "${musl}/src/math/${name}.c"\n`,
      );
      const include = [`-I${musl}/src/internal`, `-I${musl}/arch/generic`];
      await run("gcc", ["-O2", "-ffp-contract=off", "-fno-builtin", "-w", ...include, "-c", wrapper, "-o", object]);
      return object;
    }),
  );
  const sources = ["src/ekf.cpp", "src/replay.cpp", "src/io.cpp", "web/engine/bindings.cpp"].map((f) => ROOT + f);
  const flags = ["-std=c++17", "-O2", "-DNDEBUG", "-ffp-contract=off", `-I${ROOT}include`, "-isystem", eigen];
  await Promise.all(
    [false, true].map(async (scalar) => {
      const folder = join(work, scalar ? "objects-scalar" : "objects-sse2");
      mkdirSync(folder);
      const extra = scalar ? ["-DEIGEN_DONT_VECTORIZE"] : [];
      await run("g++", [...flags, ...extra, "-c", ...sources, join(work, "main.cpp")], { cwd: folder });
      const compiled = ["ekf", "replay", "io", "bindings", "main"].map((name) => join(folder, `${name}.o`));
      for (const variant of VARIANTS) {
        if (variant.scalar !== scalar) continue;
        await run("g++", [...compiled, ...(variant.musl ? objects : []), "-o", join(work, variant.id)]);
      }
    }),
  );
}

export interface ReplayPair {
  item: GoldenCase;
  method: MethodId;
  native: NativeReplay;
  wasm: RawReplay;
}

/** `pairs` can be a generator, so only one set of outputs is in memory at a time. */
export async function explainRounding(pairs: Iterable<ReplayPair>): Promise<RoundingResult> {
  const result: RoundingResult = { skipped: null, rows: [], failures: [] };
  const musl = findEmscriptenMusl();
  const eigen = findEigen();
  if (process.platform !== "linux" || process.arch !== "x64") result.skipped = "it is written for Linux on x86-64";
  else if (!musl) result.skipped = "no Emscripten folder with the musl sources was found";
  else if (!eigen) result.skipped = "no unpacked Eigen 3.4.0 was found";
  if (result.skipped || !musl || !eigen) return result;

  const work = mkdtempSync(join(tmpdir(), "navtrace-rounding-"));
  try {
    try {
      await build(work, musl, eigen);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        result.skipped = "it needs gcc and g++";
        return result;
      }
      result.failures.push(`the comparison builds did not compile: ${(error as Error).message.slice(0, 600)}`);
      return result;
    }
    result.rows = VARIANTS.map(({ label }) => ({ label, different: 0, values: 0, maxAbs: 0 }));
    let harnessDiffers = 0;
    for (const { item, method, native, wasm } of pairs) {
      const outputs = await Promise.all(
        VARIANTS.map(async ({ id }) => {
          const args = [sensorsPath(item), `${ROOT}scenarios/filter.conf`, String(METHODS.indexOf(method))];
          const { stdout } = await run(join(work, id), args, { encoding: "buffer", maxBuffer: 2 ** 26 });
          return new Float64Array(new Uint8Array(stdout).buffer);
        }),
      );
      const wasmValues = [wasm.state, wasm.cov ?? new Float64Array()];
      const nativeValues = [native.state, native.cov ?? new Float64Array()];
      outputs.forEach((output, v) => {
        const row = result.rows[v];
        let at = 0;
        for (const [part, expected] of wasmValues.entries()) {
          for (let i = 0; i < expected.length; i++, at++) {
            row.values++;
            if (output[at] !== expected[i]) {
              row.different++;
              row.maxAbs = Math.max(row.maxAbs, Math.abs(output[at] - expected[i]));
            }
            if (v === 0 && output[at] !== nativeValues[part][i]) harnessDiffers++;
          }
        }
        if (at !== output.length) result.failures.push(`${item.id} ${method}: the comparison build wrote a wrong size`);
      });
    }
    if (harnessDiffers) {
      result.failures.push(`the comparison program differs from build/navtrace_replay in ${harnessDiffers} values`);
    }
    const both = result.rows[VARIANTS.length - 1];
    if (both.different || !both.values) {
      result.failures.push(`${both.different} values still differ with both causes removed, so another cause exists`);
    }
    return result;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
