/** The guided tour of the M2 failure, from the first step to the last. */
import { MAIN_TRACK, SIDE_TRACK } from "../../src/data/tour.ts";
import type { LabPage } from "./lab-page.ts";
import { expect, test } from "./lab-page.ts";

/** Sets up a recording of the visitor's own, then opens the tour from the menu. */
async function enterFromLab(lab: LabPage): Promise<{ spec: unknown; timeS: number; digest: string; look: unknown }> {
  await lab.open();
  await lab.preset("spikes", 31);
  await lab.seek(33.3);
  await lab.legend.getByRole("button", { name: "Show Dead reckoning" }).click();
  const own = { spec: await lab.spec(), timeS: await lab.time(), digest: await lab.digest(), look: await look(lab) };
  await lab.page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Guided tour" }).click();
  await expect(card(lab)).toBeVisible();
  await expect.poll(async () => (await lab.spec()).seed).toBe(MAIN_TRACK.seed);
  await lab.settled();
  return own;
}

async function look(lab: LabPage): Promise<unknown> {
  const { visible, followed, camera, focus, showEllipses, showGps, speed } = await lab.state();
  return { visible, followed, camera, focus, showEllipses, showGps, speed };
}

const card = (lab: LabPage) => lab.page.getByRole("region", { name: "Guided tour" });

/** Compares live and published values that belong to the time now shown. */
async function checkFigures(lab: LabPage, track: typeof MAIN_TRACK, index: number): Promise<number> {
  const step = track.steps[index]!;
  const rows = card(lab).locator("tbody tr[data-lead], .tour-table tbody tr");
  let compared = 0;
  for (const [i, figure] of step.figures.entries()) {
    if (!figure.published || (figure.follows && figure.atS !== step.toS)) continue;
    const cells = rows.nth(i).getByRole("cell");
    const published = (await cells.nth(1).locator(".tour-value").textContent())!;
    await expect(cells.nth(0).locator(".tour-value"), `${step.id}: ${figure.label}`).toHaveText(published);
    compared++;
  }
  return compared;
}

/** The whole card shows without scrolling, with its tags and the run it repeats. */
async function checkCard(lab: LabPage): Promise<void> {
  const hidden = await card(lab).evaluate((node) => node.scrollHeight - node.clientHeight);
  expect(hidden, "pixels of the card out of view").toBeLessThanOrEqual(0);
  const { seed } = await lab.spec();
  await expect(card(lab)).toContainText(`Reproduction of M2 seed ${seed}, not new evidence.`);
  await expect(card(lab).locator(".tag-live:visible").first()).toBeVisible();
}

test("the tour walks to the end, its rerun matches the reports, and leaving restores the lab", async ({ lab, page }) => {
  const own = await enterFromLab(lab);
  const nav = page.getByRole("navigation", { name: "Tour steps" });
  const tour = page.getByRole("main");
  const next = nav.getByRole("button", { name: "Next", exact: true });
  await expect(nav.getByRole("button", { name: "Back", exact: true })).toBeDisabled();

  let compared = 0;
  for (const [i, step] of MAIN_TRACK.steps.entries()) {
    await expect(card(lab).getByRole("heading", { level: 2 })).toHaveText(step.heading);
    await expect(card(lab).getByRole("button", { name: `Step ${i + 1} of ${MAIN_TRACK.steps.length}` })).toBeVisible();
    // With less motion a step opens at its last moment instead of playing.
    await expect.poll(() => lab.time()).toBe(step.toS);
    compared += await checkFigures(lab, MAIN_TRACK, i);
    await checkCard(lab);
    if (i < MAIN_TRACK.steps.length - 1) await next.click();
  }
  await expect(next).toBeHidden();
  // The last step has the longest key, still on one line.
  const rows = await page.locator(".tour-key").evaluate((key) => new Set([...key.children].map((item) => (item as HTMLElement).offsetTop)).size);
  expect(rows).toBe(1);
  expect(compared).toBeGreaterThanOrEqual(10);

  // The side trip has a recording of its own.
  await tour.getByRole("button", { name: /^Side trip/ }).click();
  await expect.poll(async () => (await lab.spec()).seed).toBe(SIDE_TRACK.seed);
  await lab.settled();
  for (const [i, step] of SIDE_TRACK.steps.entries()) {
    await expect(card(lab).getByRole("heading", { level: 2 })).toHaveText(step.heading);
    await expect.poll(() => lab.time()).toBe(step.toS);
    expect(await checkFigures(lab, SIDE_TRACK, i)).toBeGreaterThan(0);
    await checkCard(lab);
    if (i < SIDE_TRACK.steps.length - 1) await next.click();
  }
  await tour.getByRole("button", { name: "Main tour", exact: true }).click();
  await expect.poll(async () => (await lab.spec()).seed).toBe(MAIN_TRACK.seed);
  await expect(card(lab).getByRole("heading", { level: 2 })).toHaveText(MAIN_TRACK.steps.at(-1)!.heading);

  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Lab", exact: true }).click();
  await expect(lab.controls).toBeVisible();
  await lab.settled();
  expect(await lab.spec()).toEqual(own.spec);
  expect(await lab.time()).toBe(own.timeS);
  expect(await look(lab)).toEqual(own.look);
  expect(await lab.digest()).toBe(own.digest);
});

test("on a phone the track, the words and the numbers show together", async ({ lab, page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await lab.open("tour");
  const next = page.getByRole("navigation", { name: "Tour steps" }).getByRole("button", { name: "Next", exact: true });
  for (const [i, step] of MAIN_TRACK.steps.entries()) {
    await expect(card(lab).getByRole("heading", { level: 2 })).toHaveText(step.heading);
    await expect(page.locator(".tour-stage canvas").first()).toBeInViewport({ ratio: 0.9 });
    if (step.figures.length > 0) {
      const last = (await card(lab).locator(".tour-table tbody tr").last().boundingBox())!;
      const buttons = (await next.boundingBox())!;
      expect(last.y + last.height, step.id).toBeLessThanOrEqual(buttons.y);
    }
    if (i < MAIN_TRACK.steps.length - 1) await next.click();
  }
});

test("arrow keys move between steps and the list jumps to any of them", async ({ lab, page }) => {
  await lab.open("tour");
  const heading = card(lab).getByRole("heading", { level: 2 });
  await expect(heading).toHaveText(MAIN_TRACK.steps[0]!.heading);
  await page.keyboard.press("ArrowRight");
  await expect(heading).toHaveText(MAIN_TRACK.steps[1]!.heading);
  await page.keyboard.press("ArrowLeft");
  await expect(heading).toHaveText(MAIN_TRACK.steps[0]!.heading);
  await card(lab).getByRole("button", { name: /^Step 1 of/ }).click();
  await card(lab).getByRole("button", { name: MAIN_TRACK.steps[6]!.heading }).click();
  await expect(heading).toHaveText(MAIN_TRACK.steps[6]!.heading);
  await expect.poll(() => lab.time()).toBe(MAIN_TRACK.steps[6]!.toS);
});

test("with motion, a step plays by itself and stops at its end", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, reducedMotion: "no-preference", viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const { toS } = MAIN_TRACK.steps[0]!;
  await page.goto("./#tour");
  const state = () =>
    page.evaluate(() => {
      const s = window.navtraceLab?.store.get();
      return s ? { timeS: s.timeS, playing: s.playing } : null;
    });
  await expect.poll(async () => (await state())?.playing).toBe(true);
  await expect.poll(state, { timeout: 30_000 }).toEqual({ timeS: toS, playing: false });
  await page.waitForTimeout(300);
  expect(await state()).toEqual({ timeS: toS, playing: false });
  await context.close();
});

test("a tour moment can be opened in the lab", async ({ lab, page }) => {
  await lab.open("tour");
  await page.getByRole("navigation", { name: "Tour steps" }).getByRole("button", { name: "Next", exact: true }).click();
  const { toS } = MAIN_TRACK.steps[1]!;
  await expect.poll(() => lab.time()).toBe(toS);
  await card(lab).getByRole("button", { name: "Open in Lab" }).click();
  await expect(lab.controls).toBeVisible();
  const { spec, timeS, view } = await lab.state();
  expect([spec.seed, timeS, view]).toEqual([MAIN_TRACK.seed, toS, "lab"]);
  await expect(lab.controls.getByLabel("Scenario")).toHaveValue("dropout_offset");
});
