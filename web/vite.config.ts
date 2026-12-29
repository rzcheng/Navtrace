import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";
import { requireEngine } from "./engine/vite-plugin.ts";

// "single" mode packs the whole site into one HTML file that opens from disk.
export default defineConfig(({ mode }) => {
  const single = mode === "single";
  return {
    base: "./",
    plugins: single ? [requireEngine(), viteSingleFile()] : [requireEngine()],
    // The filter settings and protocols are read from ../scenarios, never copied.
    server: { fs: { allow: [".."] } },
    build: {
      target: "es2022",
      outDir: single ? "dist-single" : "dist",
      chunkSizeWarningLimit: 1500,
    },
  };
});
