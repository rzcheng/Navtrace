import type { Engine, MethodRun, RawReplay } from "../core/contract.ts";

/** Loads the compiled C++ estimator. */
export async function loadEngine(): Promise<Engine> {
  throw new Error("engine not built yet");
}

/** Keeps the last row at each 100 Hz grid time, after all same-time events. */
export function sampleOnGrid(_raw: RawReplay): MethodRun {
  throw new Error("not implemented");
}
