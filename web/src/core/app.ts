import type { AppState, Engine, Preset, ScenarioSpec } from "./contract.ts";
import { DEFAULT_SPEC, FILTER_CONF, PRESETS } from "./config.ts";
import { runScenario } from "./pipeline.ts";
import { normalizeSpec, withPreset } from "./scenario.ts";
import { Store } from "./store.ts";
import { loadEngine } from "../engine/engine.ts";

export const DURATION_S = 60;

/** Anything mounted into the page. destroy() must undo every side effect. */
export interface Mounted {
  destroy(): void;
}

/** Owns the engine, the playback clock and every state change. */
export class App {
  readonly store: Store;
  engine: Engine | null = null;
  private runTimer = 0;
  private frame = 0;
  private lastFrameMs = 0;

  constructor(spec: ScenarioSpec = DEFAULT_SPEC) {
    const initial: AppState = {
      view: "lab",
      phase: "loading",
      error: null,
      spec,
      result: null,
      timeS: 0,
      playing: false,
      speed: 1,
      visible: { truth: true, dr: true, ekf: true, gated: true },
      showEllipses: true,
      showGps: true,
      camera: "orbit",
      followed: "gated",
      focus: null,
    };
    this.store = new Store(initial);
    this.store.watch((s) => s.playing, (playing) => (playing ? this.startClock() : this.stopClock()));
  }

  async start(): Promise<void> {
    try {
      this.engine = await loadEngine();
      this.runNow();
    } catch (error) {
      this.fail(error);
    }
  }

  /** Changes the simulated recording and replays it shortly afterwards. */
  setSpec(patch: Partial<ScenarioSpec>): void {
    const spec = normalizeSpec({ ...this.store.get().spec, ...patch });
    this.store.set({ spec });
    clearTimeout(this.runTimer);
    this.runTimer = window.setTimeout(() => this.runNow(), 60);
  }

  loadPreset(preset: Preset, seed = this.store.get().spec.seed): void {
    this.setSpec(withPreset({ ...DEFAULT_SPEC, seed }, preset));
  }

  presetById(id: string): Preset {
    const preset = PRESETS.find((p) => p.id === id);
    if (!preset) throw new Error(`unknown scenario preset: ${id}`);
    return preset;
  }

  /** Replays immediately. Returns once the new result is in the store. */
  runNow(): void {
    clearTimeout(this.runTimer);
    if (!this.engine) return;
    const { spec } = this.store.get();
    this.store.set({ phase: "running" });
    try {
      const result = runScenario(this.engine, spec, FILTER_CONF);
      this.store.set({ phase: "ready", error: null, result });
    } catch (error) {
      this.fail(error);
    }
  }

  seek(timeS: number): void {
    this.store.set({ timeS: Math.min(DURATION_S, Math.max(0, timeS)) });
  }

  play(): void {
    if (this.store.get().timeS >= DURATION_S) this.seek(0);
    this.store.set({ playing: true });
  }

  pause(): void {
    this.store.set({ playing: false });
  }

  toggle(): void {
    if (this.store.get().playing) this.pause();
    else this.play();
  }

  private fail(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.store.set({ phase: "error", error: message, playing: false });
  }

  private startClock(): void {
    this.lastFrameMs = performance.now();
    const tick = (now: number) => {
      // A hidden tab can return after a long gap; do not jump the playhead.
      const elapsed = Math.min(0.1, Math.max(0, (now - this.lastFrameMs) / 1000));
      this.lastFrameMs = now;
      const { timeS, speed } = this.store.get();
      const next = timeS + elapsed * speed;
      this.seek(next);
      if (next >= DURATION_S) this.pause();
      else if (this.store.get().playing) this.frame = requestAnimationFrame(tick);
    };
    this.frame = requestAnimationFrame(tick);
  }

  private stopClock(): void {
    cancelAnimationFrame(this.frame);
  }
}
