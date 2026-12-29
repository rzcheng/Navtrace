import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const GENERATED = join(ROOT, "web/src/engine/generated");

/**
 * The inputs that changed since `stamp` was written. Each of its lines is
 * "sha256  path", with paths relative to `root`. Null if it cannot be read.
 */
export function changedInputs(stamp: string, root: string): string[] | null {
  const lines = stamp.trim().split("\n").map((line) => /^([0-9a-f]{64}) [ *](.+)$/.exec(line));
  const changed: string[] = [];
  for (const line of lines) {
    if (!line) return null;
    const [, hash, path] = line as unknown as [string, string, string];
    const file = join(root, path);
    if (!existsSync(file) || createHash("sha256").update(readFileSync(file)).digest("hex") !== hash) changed.push(path);
  }
  return changed;
}

/**
 * Stops Vite with a plain instruction when the C++ estimator is not compiled,
 * or was compiled from other files than the ones in this checkout.
 */
export function requireEngine(): Plugin {
  return {
    name: "navtrace-require-engine",
    config() {
      if (!["navtrace.mjs", "info.mjs", "stamp"].every((name) => existsSync(join(GENERATED, name))))
        throw new Error("The C++ estimator has not been compiled to WebAssembly yet. Run: npm run engine");
      const changed = changedInputs(readFileSync(join(GENERATED, "stamp"), "utf8"), ROOT);
      if (changed?.length === 0) return;
      const why = changed ? ` Changed: ${changed.join(", ")}.` : "";
      throw new Error(`The compiled estimator is older than its sources.${why} Run: npm run engine`);
    },
  };
}
