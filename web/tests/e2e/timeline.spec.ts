/** The playhead: playing, pausing, and scrubbing by mouse and keyboard. */
import type { Locator } from "@playwright/test";
import { clockText } from "../../src/ui/timeline-model.ts";
import { expect, test } from "./lab-page.ts";

/** Space on each side of the time axis, as in src/ui/timeline.ts. */
const PAD_PX = 12;

/** Page position of a time on the scrubber, and seconds per pixel. */
async function axis(scrubber: Locator): Promise<{ x(timeS: number): number; y: number; secondsPerPx: number }> {
  const box = (await scrubber.boundingBox())!;
  const perSecond = (box.width - 2 * PAD_PX) / 60;
  return { x: (t) => box.x + PAD_PX + t * perSecond, y: box.y + box.height / 2, secondsPerPx: 1 / perSecond };
}

test("play moves time forward and pause stops it", async ({ lab, page }) => {
  await lab.open();
  await lab.preset("nominal");
  await lab.seek(10);
  const clock = page.locator(".timeline-clock-now");
  await expect(clock).toHaveText("10.0");

  await lab.playback.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => lab.time()).toBeGreaterThan(10.5);
  const early = await lab.time();
  await expect.poll(() => lab.time()).toBeGreaterThan(early + 0.3);

  await lab.playback.getByRole("button", { name: "Pause", exact: true }).click();
  const stopped = await lab.time();
  await page.waitForTimeout(400);
  expect(await lab.time()).toBe(stopped);
  expect((await lab.state()).playing).toBe(false);
  await expect(clock).toHaveText(clockText(stopped));
  await expect(lab.scrubber).toHaveAttribute("aria-valuenow", clockText(stopped));
});

test("the clock never shows a moment before it is reached", async ({ lab, page }) => {
  await lab.open();
  await lab.preset("dropout");
  const clock = page.locator(".timeline-clock-now");
  const flag = page.locator(".timeline-flag");
  // GPS is still missing at 39.99 s and back at 40 s.
  for (const [timeS, text] of [[39.99, "39.9"], [40, "40.0"]] as const) {
    await lab.seek(timeS);
    await expect(clock).toHaveText(text);
    await expect(flag).toHaveText(text);
  }
  // At both ends the flag stays on the ruler.
  const ruler = (await lab.scrubber.boundingBox())!;
  for (const timeS of [0, 60]) {
    await lab.seek(timeS);
    const box = (await flag.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(ruler.x - 0.5);
    expect(box.x + box.width).toBeLessThanOrEqual(ruler.x + ruler.width + 0.5);
  }
});

test("speed changes how fast time moves, and playback stops at the end", async ({ lab }) => {
  await lab.open();
  await lab.preset("nominal");
  await lab.timeline.getByRole("button", { name: "8x", exact: true }).click();
  expect((await lab.state()).speed).toBe(8);
  await lab.seek(56);
  await lab.playback.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => lab.time()).toBe(60);
  expect((await lab.state()).playing).toBe(false);
  // Playing again from the end starts over.
  await lab.playback.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(async () => (await lab.time()) > 0 && (await lab.time()) < 50).toBe(true);
});

test("the first visit starts driving by itself, unless less motion is asked for", async ({ lab, page, browser, baseURL }) => {
  await lab.open();
  await page.waitForTimeout(500);
  expect(await lab.time()).toBe(0);

  const context = await browser.newContext({ baseURL, reducedMotion: "no-preference" });
  const moving = await context.newPage();
  await moving.goto("./");
  await expect.poll(() => moving.evaluate(() => window.navtraceLab?.store.get().timeS ?? 0)).toBeGreaterThan(0.3);
  await context.close();
});

test("dragging the scrubber follows the mouse", async ({ lab, page }) => {
  await lab.open();
  await lab.preset("nominal");
  const { x, y, secondsPerPx } = await axis(lab.scrubber);
  await page.mouse.move(x(15), y);
  await page.mouse.down();
  expect(Math.abs((await lab.time()) - 15)).toBeLessThanOrEqual(secondsPerPx);
  await page.mouse.move(x(30), y, { steps: 4 });
  expect(Math.abs((await lab.time()) - 30)).toBeLessThanOrEqual(secondsPerPx);
  // Past the end the playhead stays at the end.
  await page.mouse.move(x(60) + 200, y, { steps: 2 });
  expect(await lab.time()).toBe(60);
  await page.mouse.move(x(45), y, { steps: 2 });
  await page.mouse.up();
  const released = await lab.time();
  expect(Math.abs(released - 45)).toBeLessThanOrEqual(secondsPerPx);
  await page.mouse.move(x(5), y);
  expect(await lab.time()).toBe(released);
});

test("scrubbing during playback carries on from the new time", async ({ lab, page }) => {
  await lab.open();
  await lab.preset("nominal");
  await lab.playback.getByRole("button", { name: "Play", exact: true }).click();
  const { x, y } = await axis(lab.scrubber);
  await page.mouse.move(x(40), y);
  await page.mouse.down();
  expect((await lab.state()).playing).toBe(false);
  await page.mouse.up();
  await expect.poll(() => lab.time()).toBeGreaterThan(40.2);
  expect((await lab.state()).playing).toBe(true);
});

test("the keyboard moves the playhead", async ({ lab, page }) => {
  await lab.open();
  await lab.preset("dropout");
  await lab.scrubber.focus();
  const presses: [string, number][] = [
    ["End", 60],
    ["ArrowRight", 60],
    ["ArrowLeft", 59.9],
    ["Shift+ArrowLeft", 58.9],
    ["PageDown", 53.9],
    ["PageUp", 58.9],
    ["Home", 0],
    ["ArrowLeft", 0],
    ["ArrowRight", 0.1],
  ];
  for (const [key, expected] of presses) {
    await page.keyboard.press(key);
    expect(await lab.time(), key).toBeCloseTo(expected, 9);
  }
  await expect(lab.scrubber).toHaveAttribute("aria-valuetext", "0.1 seconds");

  await page.keyboard.press("Space");
  expect((await lab.state()).playing).toBe(true);
  await page.keyboard.press("Space");
  expect((await lab.state()).playing).toBe(false);

  // GPS is missing from 20 s up to 40 s, so the next fix is on the far side.
  await lab.seek(19.8);
  await lab.playback.getByRole("button", { name: "Next GPS fix" }).click();
  expect(await lab.time()).toBeCloseTo(40, 9);
  await lab.playback.getByRole("button", { name: "Previous GPS fix" }).click();
  expect(await lab.time()).toBeCloseTo(19.8, 9);
});

test("the error chart is another way to move the playhead", async ({ lab, page }) => {
  await lab.open();
  await lab.preset("nominal");
  await lab.seek(20);
  const chart = page.locator('[data-chart="error"]').getByRole("slider").first();
  await chart.scrollIntoViewIfNeeded();
  await expect(chart).toHaveAttribute("aria-valuenow", "20.00");
  // What it reads out is the live value at the playhead.
  const error = await page.evaluate(() => window.navtraceLab!.store.get().result!.methods.dr.series.positionErrorM[2000]!);
  expect((await chart.getAttribute("aria-valuetext"))!.split(", ")[0]).toBe(`20.00 s. Dead reckoning ${error.toFixed(2)} m`);
  // Arrow keys read values along the chart; Enter takes the playhead there.
  await chart.focus();
  await page.keyboard.press("PageUp");
  await page.keyboard.press("ArrowRight");
  expect(await lab.time()).toBe(20);
  await page.keyboard.press("Enter");
  expect(await lab.time()).toBeCloseTo(25.2, 9);
});
