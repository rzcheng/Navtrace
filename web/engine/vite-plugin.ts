import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

const GENERATED = ["navtrace.mjs", "info.mjs"].map((name) =>
  fileURLToPath(new URL(`../src/engine/generated/${name}`, import.meta.url)),
);

/** Stops Vite with a plain instruction when the C++ estimator is not compiled. */
export function requireEngine(): Plugin {
  return {
    name: "navtrace-require-engine",
    config() {
      if (GENERATED.every((file) => existsSync(file))) return;
      throw new Error(
        "The C++ estimator has not been compiled to WebAssembly yet. Run: npm run engine",
      );
    },
  };
}
