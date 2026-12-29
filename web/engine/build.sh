#!/usr/bin/env bash
# Compiles the repository's own estimator to WebAssembly for the browser lab.
# usage: npm run engine            (does nothing if the inputs have not changed)
#        npm run engine -- --force
#
# Reads ../include and ../src exactly as they are and writes only to
# web/src/engine/generated and web/.deps, both ignored by Git.
set -euo pipefail

emscripten_version=4.0.15
eigen_version=3.4.0
# Same archive and hash as CMakeLists.txt.
eigen_url="https://gitlab.com/libeigen/eigen/-/archive/3.4.0/eigen-3.4.0.tar.gz"
eigen_sha256=8586084f71f9bde545ee7fa6d00288b264a2b7ac3607b974e54d13e7162c1c72

web="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
root="$(cd "$web/.." && pwd)"
deps="$web/.deps"
out="$web/src/engine/generated"

sources=(src/ekf.cpp src/replay.cpp src/io.cpp)
headers=(include/navtrace/ekf.hpp include/navtrace/replay.hpp include/navtrace/io.hpp)

# Warnings match navtrace_checks() in CMakeLists.txt. No fast-math and no fused
# multiply-add, so every operation rounds as plain IEEE double arithmetic.
compile_flags=(-std=c++17 -O2 -DNDEBUG -ffp-contract=off -fwasm-exceptions
  -Wall -Wextra -Wpedantic -Wconversion -Wshadow -Werror)
link_flags=(-O2 -fwasm-exceptions
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sSINGLE_FILE=1 -sENVIRONMENT=web -sSTRICT=1
  -sFILESYSTEM=0 -sDYNAMIC_EXECUTION=0 -sALLOW_MEMORY_GROWTH=1
  -sEXPORTED_FUNCTIONS=_navtrace_run,_navtrace_error,_navtrace_gps_columns,_malloc,_free
  -sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAP32,HEAPF64,UTF8ToString)

say() { echo "engine: $*"; }
fail() { echo "engine: error: $*" >&2; exit 1; }

# Prints "hash  path" for each file.
hashes() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }
sha256() { hashes "$@" | awk '{ print $1 }'; }

is_pinned_emcc() {
  [ -x "$1" ] && "$1" --version 2>/dev/null | head -n 1 | grep -qF " $emscripten_version "
}

find_emcc() {
  local candidate
  for candidate in "$(command -v emcc || true)" \
    "${EMSDK:+$EMSDK/upstream/emscripten/emcc}" \
    /opt/toolchains/emsdk/upstream/emscripten/emcc \
    "$deps/emsdk/upstream/emscripten/emcc"; do
    [ -n "$candidate" ] || continue
    if is_pinned_emcc "$candidate"; then emxx="$(dirname "$candidate")/em++"; return 0; fi
    [ ! -e "$candidate" ] || say "skipping $candidate (not Emscripten $emscripten_version)"
  done
  return 1
}

install_emsdk() {
  say "installing Emscripten $emscripten_version into $deps/emsdk (large download)"
  command -v git >/dev/null || fail "git is needed to install Emscripten"
  mkdir -p "$deps"
  [ -d "$deps/emsdk" ] || git clone --quiet --depth 1 --branch "$emscripten_version" \
    https://github.com/emscripten-core/emsdk.git "$deps/emsdk" || fail "could not download emsdk"
  "$deps/emsdk/emsdk" install "$emscripten_version" || fail "emsdk install failed"
  "$deps/emsdk/emsdk" activate "$emscripten_version" || fail "emsdk activate failed"
}

is_pinned_eigen() {
  local macros="$1/Eigen/src/Core/util/Macros.h"
  [ -f "$macros" ] &&
    [ "$(awk '/^#define EIGEN_(WORLD|MAJOR|MINOR)_VERSION/ { printf "%s%s", dot, $3; dot = "." }' "$macros")" = "$eigen_version" ]
}

find_eigen() {
  local candidate
  for candidate in "$root/build/_deps/eigen-src" "$root/.deps/eigen-src" "$deps/eigen-$eigen_version"; do
    if is_pinned_eigen "$candidate"; then eigen="$candidate"; return 0; fi
  done
  return 1
}

install_eigen() {
  local archive="$root/.deps/eigen-$eigen_version.tar.gz"
  if [ ! -f "$archive" ]; then
    archive="$deps/eigen-$eigen_version.tar.gz"
    mkdir -p "$deps"
    say "downloading Eigen $eigen_version"
    curl -fsSL --retry 3 -o "$archive.part" "$eigen_url" || fail "could not download $eigen_url"
    mv "$archive.part" "$archive"
  fi
  [ "$(sha256 "$archive")" = "$eigen_sha256" ] || fail "$archive has the wrong SHA-256; delete it and run again"
  mkdir -p "$deps/eigen-$eigen_version"
  tar -xzf "$archive" --strip-components=1 -C "$deps/eigen-$eigen_version" || fail "could not unpack $archive"
}

cd "$root"
for file in "${sources[@]}" "${headers[@]}" scenarios/filter.conf; do
  [ -f "$file" ] || fail "missing $file; run this inside a full NavTrace checkout"
done

# This script is hashed too, so changing a flag or a pinned version rebuilds.
# vite-plugin.ts reads these lines to refuse an outdated engine.
stamp="$(hashes "${sources[@]}" "${headers[@]}" scenarios/filter.conf web/engine/bindings.cpp web/engine/build.sh)"
if [ "${1:-}" != "--force" ] && [ -f "$out/navtrace.mjs" ] && [ -f "$out/info.mjs" ] &&
  [ "$(cat "$out/stamp" 2>/dev/null)" = "$stamp" ]; then
  say "up to date"
  exit 0
fi

find_emcc || { install_emsdk; find_emcc || fail "Emscripten $emscripten_version is still not usable"; }
find_eigen || { install_eigen; find_eigen || fail "Eigen $eigen_version is still not usable"; }

say "compiling ${sources[*]} with Emscripten $emscripten_version and Eigen $eigen_version"
mkdir -p "$out"
work="$(mktemp -d "$out/.build.XXXXXX")"
trap 'rm -rf "$work"' EXIT

objects=()
jobs=()
for file in "${sources[@]}" web/engine/bindings.cpp; do
  object="$work/$(basename "$file" .cpp).o"
  objects+=("$object")
  "$emxx" "${compile_flags[@]}" -Iinclude -isystem "$eigen" -c "$file" -o "$object" &
  jobs+=($!)
done
for job in "${jobs[@]}"; do wait "$job" || fail "compilation failed"; done
"$emxx" "${link_flags[@]}" "${objects[@]}" -o "$work/navtrace.mjs" || fail "link failed"

{
  printf 'export default {\n'
  printf '  "compiler": "Emscripten %s",\n  "eigen": "%s",\n' "$emscripten_version" "$eigen_version"
  printf '  "filterConf": "%s",\n  "sources": {' "$(sha256 scenarios/filter.conf)"
  comma=""
  for file in "${sources[@]}" "${headers[@]}"; do
    printf '%s\n    "%s": "%s"' "$comma" "$file" "$(sha256 "$file")"
    comma=","
  done
  printf '\n  }\n};\n'
} > "$work/info.mjs"

# Load it once so a broken build fails here and not on the page.
node --input-type=module -e '
  const { default: create } = await import(process.argv[1]);
  const { default: info } = await import(process.argv[2]);
  const module = await create();
  if (!(module._navtrace_gps_columns() > 0) || !info.compiler) throw new Error("the module did not start");
' "file://$work/navtrace.mjs" "file://$work/info.mjs" || fail "the compiled module does not load"

rm -f "$out/stamp"
mv -f "$work/navtrace.mjs" "$work/info.mjs" "$out/"
printf '%s\n' "$stamp" > "$out/stamp"
say "wrote src/engine/generated/navtrace.mjs ($(wc -c < "$out/navtrace.mjs" | tr -d ' ') bytes)"
