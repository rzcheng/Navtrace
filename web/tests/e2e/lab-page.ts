/** Shared helpers: opening the site, reading its state and looking at the 3D view. */
import { test as base, expect } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import type { AppState, MethodId, MethodMetrics, ScenarioSpec, ViewId } from "../../src/core/contract.ts";

export { expect };

export const DEVELOPMENT_SEED = 20260921;
export const VIEWS: readonly { id: ViewId; link: string; title: string }[] = [
  { id: "lab", link: "Lab", title: "NavTrace Lab" },
  { id: "compare", link: "Compare", title: "Compare | NavTrace Lab" },
  { id: "tour", link: "Guided tour", title: "Guided tour | NavTrace Lab" },
  { id: "learn", link: "How it works", title: "How it works | NavTrace Lab" },
  { id: "evidence", link: "Evidence", title: "Evidence | NavTrace Lab" },
];

type Plain = Omit<AppState, "result">;
export type Color = readonly [number, number, number];

export interface Picture {
  width: number;
  height: number;
  /** Different colors after dropping the low 4 bits of each channel. */
  colors: number;
  /** Share of the picture taken by its most common color. */
  largestShare: number;
  /** Pixels close to each color asked for. */
  near: number[];
  /** Changes when any pixel changes. */
  hash: number;
}

export class LabPage {
  readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async open(view: ViewId | "" = "lab"): Promise<void> {
    await this.page.goto(view === "" ? "./" : `./#${view}`);
    await this.settled();
  }

  /** Waits until the result on the page belongs to the current settings. */
  async settled(): Promise<void> {
    await this.page.waitForFunction(() => {
      const state = window.navtraceLab?.store.get();
      if (state?.phase === "error") throw new Error(`the page reports: ${state.error}`);
      return state?.phase === "ready" && state.result?.recording.spec === state.spec;
    });
  }

  /**
   * Waits until no transition is running for a few frames in a row. With less
   * motion every property still has a very short transition, and an inherited
   * one such as visibility reaches the page one nesting level per frame. Until
   * then a scan finds text that is not there yet.
   */
  async atRest(): Promise<void> {
    await this.page.evaluate(async () => {
      const until = performance.now() + 10_000;
      for (let still = 0; still < 5; ) {
        if (performance.now() > until) throw new Error("something on the page never stops moving");
        await new Promise((done) => requestAnimationFrame(done));
        still = document.getAnimations().length === 0 ? still + 1 : 0;
      }
    });
  }

  /** Scrolls down the page, so sections that load when they come near all load. */
  async loadSections(): Promise<void> {
    const waiting = this.page.getByText("Loading this section.");
    await expect(async () => {
      if ((await waiting.count()) > 0) await waiting.first().scrollIntoViewIfNeeded({ timeout: 500 });
      await expect(waiting).toHaveCount(0, { timeout: 500 });
    }).toPass({ timeout: 20_000 });
    await this.page.evaluate(() => window.scrollTo(0, 0));
  }

  state(): Promise<Plain> {
    return this.page.evaluate(() => {
      const { result: _result, ...rest } = window.navtraceLab!.store.get();
      return rest;
    });
  }

  async spec(): Promise<ScenarioSpec> {
    return (await this.state()).spec;
  }

  async time(): Promise<number> {
    return (await this.state()).timeS;
  }

  metrics(): Promise<Record<MethodId, MethodMetrics>> {
    return this.page.evaluate(() => {
      const { dr, ekf, gated } = window.navtraceLab!.store.get().result!.methods;
      return { dr: dr.metrics, ekf: ekf.metrics, gated: gated.metrics };
    });
  }

  /** Loads a study scenario without the controls, to set the scene for a test. */
  async preset(id: string, seed = DEVELOPMENT_SEED): Promise<void> {
    await this.page.evaluate(
      ([id, seed]) => {
        const app = window.navtraceLab!;
        app.pause();
        app.loadPreset(app.presetById(id), seed);
      },
      [id, seed] as const,
    );
    await this.settled();
  }

  async seek(timeS: number): Promise<void> {
    await this.page.evaluate((t) => window.navtraceLab!.seek(t), timeS);
  }

  /** SHA-256 over every sensor reading, state, covariance and GPS decision. */
  digest(): Promise<string> {
    return this.page.evaluate(async () => {
      const { recording, methods } = window.navtraceLab!.store.get().result!;
      const { tUs, kind, z1, z2, r11, r12, r22 } = recording.sensors;
      const arrays: ArrayBufferView[] = [tUs, kind, z1, z2, r11, r12, r22];
      for (const { run } of Object.values(methods)) {
        arrays.push(run.px, run.py, run.yaw, run.speed, run.omega, run.bias, run.gps.status, run.gps.nis);
        if (run.cov) arrays.push(run.cov);
      }
      const bytes = await new Blob(arrays as BlobPart[]).arrayBuffer();
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      return [...hash].map((b) => b.toString(16).padStart(2, "0")).join("");
    });
  }

  /** Waits until the 3D view has drawn a run and stopped moving. */
  async stageStill(): Promise<void> {
    await this.page.waitForFunction(
      () => document.querySelector<HTMLElement>(".stage[data-ready=true]") !== null,
    );
    await this.page.evaluate(async () => {
      const stage = document.querySelector<HTMLElement>(".stage")!;
      const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
      const until = performance.now() + 20_000;
      let last = "";
      while (last !== stage.dataset.frame) {
        if (performance.now() > until) throw new Error("the 3D view never stopped drawing");
        last = stage.dataset.frame!;
        await wait(350);
      }
    });
  }

  /**
   * Reads the WebGL canvas itself, without the panels over it. The drawing is
   * only readable in the frame that made it, so this asks for a fresh one.
   * `part` picks a vertical slice as [from, to] shares of the width.
   */
  async picture(near: readonly Color[] = [], part: readonly [number, number] = [0, 1]): Promise<Picture> {
    await this.stageStill();
    return this.page.evaluate(
      async ({ near, part }) => {
        const app = window.navtraceLab!;
        const stage = document.querySelector<HTMLElement>(".stage")!;
        const canvas = stage.querySelector("canvas")!;
        const { timeS } = app.store.get();
        const before = stage.dataset.frame;
        const copy = document.createElement("canvas");
        const x0 = Math.round(canvas.width * part[0]);
        copy.width = Math.round(canvas.width * part[1]) - x0;
        copy.height = canvas.height;
        const context = copy.getContext("2d", { willReadFrequently: true })!;
        // Too small a step to move anything, but enough to ask for a frame.
        app.seek(timeS > 0 ? timeS - 1e-9 : 1e-9);
        await new Promise<void>((done) =>
          requestAnimationFrame(() => {
            context.drawImage(canvas, -x0, 0);
            done();
          }),
        );
        app.seek(timeS);
        if (stage.dataset.frame === before) throw new Error("the 3D view did not draw a new frame");
        const { data } = context.getImageData(0, 0, copy.width, copy.height);
        const counts = new Map<number, number>();
        const found = near.map(() => 0);
        let hash = 2166136261;
        for (let i = 0; i < data.length; i += 4) {
          const [r, g, b] = [data[i]!, data[i + 1]!, data[i + 2]!];
          const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
          counts.set(key, (counts.get(key) ?? 0) + 1);
          hash = Math.imul(hash ^ ((r << 16) | (g << 8) | b), 16777619);
          near.forEach((c, k) => {
            if (Math.abs(r - c[0]) + Math.abs(g - c[1]) + Math.abs(b - c[2]) <= 30) found[k]!++;
          });
        }
        const pixels = data.length / 4;
        return {
          width: copy.width,
          height: copy.height,
          colors: counts.size,
          largestShare: Math.max(...counts.values()) / pixels,
          near: found,
          hash,
        };
      },
      { near, part },
    );
  }

  // ------------------------------------------------------------- landmarks

  get controls(): Locator {
    return this.page.getByRole("region", { name: "Simulation controls" });
  }

  get timeline(): Locator {
    return this.page.getByRole("region", { name: "Timeline" });
  }

  get playback(): Locator {
    return this.timeline.getByRole("group", { name: "Playback", exact: true });
  }

  get scrubber(): Locator {
    return this.timeline.getByRole("slider", { name: "Time in the recording" });
  }

  get faults(): Locator {
    return this.timeline.getByRole("group", { name: "GPS faults" });
  }

  get legend(): Locator {
    return this.page.getByRole("region", { name: "Legend and view" });
  }

  /** Opens a folded section of the controls. */
  async openSection(title: string): Promise<void> {
    const section = this.controls.locator("details", { has: this.page.getByRole("heading", { name: title }) });
    if (!(await section.evaluate((node: HTMLDetailsElement) => node.open))) await section.locator("summary").click();
  }
}

/** "#rrggbb" as three numbers. */
export const rgb = (hex: string): Color => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as unknown as Color;

/**
 * Every test also fails on any console error, uncaught exception, failed
 * request or request to another host.
 */
export const test = base.extend<{ lab: LabPage }>({
  lab: async ({ page, baseURL }, use) => {
    const problems: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") problems.push(`console error: ${message.text()}`);
    });
    page.on("pageerror", (error) => problems.push(`uncaught: ${error.message}`));
    page.on("requestfailed", (request) => problems.push(`failed request: ${request.url()}`));
    page.on("response", (response) => {
      if (response.status() >= 400) problems.push(`${response.status()} for ${response.url()}`);
    });
    page.on("request", (request) => {
      const { protocol, origin } = new URL(request.url());
      if (protocol.startsWith("http") && origin !== new URL(baseURL!).origin) {
        problems.push(`request to another host: ${request.url()}`);
      }
    });
    await use(new LabPage(page));
    expect(problems).toEqual([]);
  },
});
