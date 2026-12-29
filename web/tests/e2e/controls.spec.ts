/** GPS faults, sensor noise and seeds, all through the visible controls. */
import type { Locator, Page } from "@playwright/test";
import type { LabPage } from "./lab-page.ts";
import { DEVELOPMENT_SEED, expect, test } from "./lab-page.ts";

/** The GPS readings that reached the filter, as [seconds, x, y, variance]. */
const readings = (page: Page) =>
  page.evaluate(() => {
    const { sensors } = window.navtraceLab!.store.get().result!.recording;
    const rows: [number, number, number, number][] = [];
    for (let i = 0; i < sensors.count; i++) {
      if (sensors.kind[i] === 2) rows.push([sensors.tUs[i]! / 1e6, sensors.z1[i]!, sensors.z2[i]!, sensors.r11[i]!]);
    }
    return rows;
  });

/** Basic EKF position at one moment. */
const ekfAt = (page: Page, timeS: number) =>
  page.evaluate((i) => {
    const { px, py } = window.navtraceLab!.store.get().result!.methods.ekf.run;
    return [px[i]!, py[i]!];
  }, Math.round(timeS * 100));

async function openNominal(lab: LabPage, timeS = 20): Promise<void> {
  await lab.open();
  await lab.preset("nominal");
  await lab.seek(timeS);
}

test("dropping GPS removes the fixes after the playhead and nothing before", async ({ lab, page }) => {
  await openNominal(lab);
  const before = { all: await readings(page), at20: await ekfAt(page, 20), at30: await ekfAt(page, 30) };
  expect(before.all).toHaveLength(301);

  await lab.controls.getByLabel("Seconds without GPS").fill("10");
  await lab.controls.getByRole("button", { name: "Drop GPS" }).click();
  await lab.settled();
  expect((await lab.spec()).outages).toEqual([{ startUs: 20_200_000, endUs: 30_200_000 }]);
  await expect(lab.controls).toContainText("GPS dropped, 20.2 to 30.2 s.");

  const after = await readings(page);
  expect(after).toEqual(before.all.filter(([t]) => t < 20.2 || t >= 30.2));
  expect(after).toHaveLength(251);
  expect(await ekfAt(page, 20)).toEqual(before.at20);
  expect(await ekfAt(page, 30)).not.toEqual(before.at30);

  await expect(lab.faults.getByRole("button", { name: "No GPS, 20.2 to 30.2 s" })).toBeVisible();
  await expect(lab.timeline.getByRole("img", { name: /^Basic EKF, live demo/ })).toHaveAccessibleName(
    /251 GPS fixes accepted, 0 rejected, 50 missing/,
  );
});

test("a spike moves exactly one fix, and undo puts it back", async ({ lab, page }) => {
  await openNominal(lab);
  const before = await readings(page);
  const digest = await lab.digest();

  await lab.controls.getByLabel(/^East/).fill("12");
  await lab.controls.getByLabel(/^North/).fill("-7.5");
  await lab.controls.getByRole("button", { name: "Add a spike" }).click();
  await lab.settled();
  expect((await lab.spec()).offsets).toEqual([{ startUs: 20_200_000, endUs: 20_400_000, dx: 12, dy: -7.5 }]);

  const after = await readings(page);
  const moved = after.filter((row, i) => row[1] !== before[i]![1] || row[2] !== before[i]![2]);
  expect(moved.map(([t]) => t)).toEqual([20.2]);
  const original = before.find(([t]) => t === 20.2)!;
  expect(moved[0]![1] - original[1]).toBeCloseTo(12, 9);
  expect(moved[0]![2] - original[2]).toBeCloseTo(-7.5, 9);
  const metrics = await lab.metrics();
  expect([metrics.ekf.faultAccepted, metrics.ekf.faultRejected]).toEqual([1, 0]);
  expect(metrics.gated.faultAccepted + metrics.gated.faultRejected).toBe(1);
  await expect(lab.faults.getByRole("button", { name: "Spike 12, \u22127.5 m, 20.2 to 20.4 s" })).toBeVisible();

  await lab.controls.getByRole("button", { name: "Undo" }).click();
  await lab.settled();
  expect((await lab.spec()).offsets).toEqual([]);
  expect(await lab.digest()).toBe(digest);
});

test("an offset shifts every fix in its interval", async ({ lab, page }) => {
  await openNominal(lab, 30);
  const before = await readings(page);
  await lab.controls.getByLabel(/^East/).fill("-4");
  await lab.controls.getByLabel(/^North/).fill("6");
  await lab.controls.getByLabel("Seconds of offset").fill("4");
  await lab.controls.getByRole("button", { name: "Add an offset" }).click();
  await lab.settled();
  expect((await lab.spec()).offsets).toEqual([{ startUs: 30_200_000, endUs: 34_200_000, dx: -4, dy: 6 }]);

  const after = await readings(page);
  expect(after).toHaveLength(301);
  after.forEach(([t, x, y], i) => {
    const inside = t >= 30.2 && t < 34.2;
    expect(x - before[i]![1], `x at ${t} s`).toBeCloseTo(inside ? -4 : 0, 9);
    expect(y - before[i]![2], `y at ${t} s`).toBeCloseTo(inside ? 6 : 0, 9);
  });
  const { ekf } = await lab.metrics();
  expect(ekf.faultAccepted + ekf.faultRejected).toBe(20);
});

test("a fault can be dragged, nudged, retyped and deleted on the timeline", async ({ lab, page }) => {
  await openNominal(lab);
  const digest = await lab.digest();
  await lab.controls.getByRole("button", { name: "Drop GPS" }).click();
  await lab.settled();
  const outage = async () => {
    await lab.settled();
    return (await lab.spec()).outages;
  };
  const block = lab.faults.getByRole("button", { name: /^No GPS/ });

  // Ten seconds to the right, by mouse.
  const lane = (await lab.scrubber.boundingBox())!;
  const perSecond = (lane.width - 24) / 60;
  const box = (await block.boundingBox())!;
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 5 * perSecond, y, { steps: 3 });
  await page.mouse.move(x + 10 * perSecond, y, { steps: 3 });
  await page.mouse.up();
  expect(await outage()).toEqual([{ startUs: 30_200_000, endUs: 40_200_000 }]);

  // One fix to the left, then five more, by keyboard.
  await expect(block).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  expect(await outage()).toEqual([{ startUs: 30_000_000, endUs: 40_000_000 }]);
  await page.keyboard.press("Shift+ArrowLeft");
  expect(await outage()).toEqual([{ startUs: 29_000_000, endUs: 39_000_000 }]);

  // A typed end time.
  const editor = page.getByRole("dialog", { name: "GPS outage" });
  await expect(editor).toBeVisible();
  await editor.getByLabel("End (s)").fill("35");
  await editor.getByLabel("End (s)").press("Enter");
  expect(await outage()).toEqual([{ startUs: 29_000_000, endUs: 35_000_000 }]);
  expect(await readings(page)).toHaveLength(301 - 30);

  await page.keyboard.press("Escape");
  await expect(editor).toBeHidden();
  await expect(block).toBeFocused();
  await page.keyboard.press("Delete");
  expect(await outage()).toEqual([]);
  await expect(block).toHaveCount(0);
  expect(await lab.digest()).toBe(digest);
});

test("clearing the faults brings back the untouched recording", async ({ lab }) => {
  await openNominal(lab);
  const nominal = await lab.digest();
  await lab.controls.getByLabel("Scenario").selectOption("dropout_offset");
  await lab.settled();
  const { outages, offsets } = await lab.spec();
  expect([outages.length, offsets.length]).toEqual([1, 1]);
  expect(await lab.digest()).not.toBe(nominal);
  await lab.controls.getByRole("button", { name: "Clear faults" }).click();
  await lab.settled();
  expect(await lab.spec()).toMatchObject({ outages: [], offsets: [] });
  await expect(lab.controls.getByRole("button", { name: "Clear faults" })).toBeDisabled();
  await expect(lab.controls.getByLabel("Scenario")).toHaveValue("nominal");
  await expect(lab.faults.getByText("No GPS faults")).toBeVisible();
  expect(await lab.digest()).toBe(nominal);
});

test("sensor noise changes the readings and their stated variance", async ({ lab, page }) => {
  await openNominal(lab);
  const nominal = await lab.digest();
  await lab.openSection("Noise");
  const box = lab.controls.getByRole("spinbutton", { name: /^GPS noise/ });
  await box.fill("1.5");
  await box.press("Enter");
  await lab.settled();
  expect((await lab.spec()).gpsNoiseStdM).toBe(1.5);
  expect(new Set((await readings(page)).map((row) => row[3]))).toEqual(new Set([2.25]));
  const noisy = await lab.digest();
  expect(noisy).not.toBe(nominal);

  // A refused value says why and leaves the run alone.
  await box.fill("0");
  await box.press("Enter");
  await expect(lab.controls.getByRole("alert").filter({ visible: true })).toContainText("Noise must be above zero.");
  expect((await lab.spec()).gpsNoiseStdM).toBe(1.5);

  for (const [name, key] of [
    ["Wheel noise slider", "wheelNoiseStdMps"],
    ["Gyro noise slider", "gyroNoiseStdRadps"],
    ["True gyro bias slider", "gyroBiasRadps"],
  ] as const) {
    const before = { value: (await lab.spec())[key], digest: await lab.digest() };
    await lab.controls.getByRole("slider", { name }).press("ArrowRight");
    await lab.settled();
    expect((await lab.spec())[key], name).toBeGreaterThan(before.value);
    expect(await lab.digest(), name).not.toBe(before.digest);
  }

  await lab.controls.getByRole("button", { name: "Reset all to defaults" }).click();
  await lab.settled();
  expect(await lab.digest()).toBe(nominal);
});

test("a new seed changes the run and the same seed repeats it exactly", async ({ lab, page }) => {
  await openNominal(lab);
  const first = await lab.digest();
  await lab.openSection("Seed");
  const seed = lab.controls.getByRole("spinbutton", { name: "Seed", exact: true });
  await seed.fill("123");
  await seed.press("Enter");
  await lab.settled();
  expect((await lab.spec()).seed).toBe(123);
  const other = await lab.digest();
  expect(other).not.toBe(first);

  await lab.controls.getByRole("button", { name: String(DEVELOPMENT_SEED) }).click();
  await lab.settled();
  expect(await lab.digest()).toBe(first);

  // Also in a page that starts from nothing.
  await page.reload();
  await lab.settled();
  await lab.preset("nominal", 123);
  expect(await lab.digest()).toBe(other);

  await lab.openSection("Seed");
  await lab.controls.getByRole("button", { name: "New seed" }).click();
  await lab.settled();
  expect((await lab.spec()).seed).not.toBe(123);
  expect(await lab.digest()).not.toBe(other);
});

/** Share of an element that nothing else covers, from a grid of points. */
const uncovered = (target: Locator) =>
  target.evaluate((node) => {
    const box = node.getBoundingClientRect();
    let seen = 0;
    for (let i = 0; i < 15; i++) {
      const x = box.left + (box.width * ((i % 5) + 0.5)) / 5;
      const y = box.top + (box.height * (Math.floor(i / 5) + 0.5)) / 3;
      const hit = document.elementFromPoint(x, y);
      if (hit && node.contains(hit)) seen++;
    }
    return seen / 15;
  });

for (const [width, height] of [
  [1280, 720],
  [1440, 900],
] as const) {
  test(`the answer to a fault button moves and covers nothing, at ${width} by ${height}`, async ({ lab, page }) => {
    await page.setViewportSize({ width, height });
    await openNominal(lab, 10);
    const buttons = ["Drop GPS", "Add a spike", "Add an offset"].map((name) => lab.controls.getByRole("button", { name }));
    const places = () => Promise.all(buttons.map((button) => button.boundingBox()));
    const before = await places();
    const said = lab.controls.locator(".controls-start");
    await expect(said).toHaveText("Start at 10.2 s");
    // One press after another without moving the playhead; the last is refused.
    for (const [button, message] of [
      [1, "Spike added at 10.2 s."],
      [2, "Offset added, 10.2 to 20.2 s. It replaces the older spike."],
      [0, "GPS dropped, 10.2 to 20.2 s."],
      [0, "GPS is already dropped, 10.2 to 20.2 s."],
    ] as const) {
      await buttons[button]!.focus();
      await page.keyboard.press("Enter");
      await lab.settled();
      await expect(said).toHaveText(message);
      await expect(buttons[button]!).toBeFocused();
      expect(await places(), message).toEqual(before);
      expect(await uncovered(said), message).toBe(1);
      for (const each of buttons) expect(await uncovered(each), message).toBe(1);
    }
  });

  test(`faults, noise and seed can all be reached at first look, at ${width} by ${height}`, async ({ lab, page }) => {
    await page.setViewportSize({ width, height });
    await openNominal(lab, 0);
    const tabs = lab.controls.getByRole("tab");
    await expect(tabs).toHaveText(["GPS faults None", "Noise Default", `Seed ${DEVELOPMENT_SEED}`]);
    for (const tab of await tabs.all()) expect(await uncovered(tab)).toBe(1);
    await tabs.first().focus();
    await page.keyboard.press("ArrowRight");
    await expect(tabs.nth(1)).toBeFocused();
    await expect(lab.controls.getByRole("spinbutton", { name: /^GPS noise/ })).toBeVisible();
    await expect(lab.controls.getByRole("button", { name: "Drop GPS" })).toBeHidden();
  });
}

test("a rerun of a published recording names its study", async ({ lab }) => {
  await lab.open();
  const note = lab.controls.getByText("Reproduction", { exact: true });
  await expect(note).toHaveCount(0);
  for (const [preset, seed, study] of [
    ["dropout", 81001, "M3"],
    ["nominal", 70001, "M2"],
  ] as const) {
    await lab.preset(preset, seed);
    await expect(note.locator("..")).toContainText(
      `Reproduction of a recording from the ${study} study, not new evidence.`,
    );
    await expect(lab.controls.getByRole("link", { name: `${study} report` })).toHaveAttribute(
      "href",
      `https://github.com/rzcheng/Navtrace/blob/main/docs/${study.toLowerCase()}_results.md`,
    );
  }
  await lab.preset("nominal", 123);
  await expect(note).toHaveCount(0);
});

test("there is no control for the filter's own tuning", async ({ lab }) => {
  await lab.open();
  await lab.openSection("Noise");
  await lab.openSection("Seed");
  const names = await lab.controls
    .locator("input, select")
    .evaluateAll((nodes) =>
      nodes.map((node) => {
        const input = node as HTMLInputElement;
        return input.getAttribute("aria-label") ?? [...(input.labels ?? [])].map((l) => l.textContent).join(" ");
      }),
    );
  expect(names.length).toBeGreaterThan(10);
  expect(names.filter((name) => name.trim() === "")).toEqual([]);
  expect(names.filter((name) => /process|prior|threshold|gate|chi|tuning/i.test(name))).toEqual([]);
});

test("the fault buttons and the offset pad fit without scrolling at 1440 by 900", async ({ lab, page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openNominal(lab, 10);
  // With faults to clear and to undo, so that every button is switched on.
  await lab.controls.getByRole("button", { name: "Drop GPS" }).click();
  await lab.settled();
  for (const name of ["Drop GPS", "Add a spike", "Add an offset", "Clear faults", "Undo", "Reset all to defaults"]) {
    expect(await uncovered(lab.controls.getByRole("button", { name })), name).toBe(1);
  }
  expect(await uncovered(lab.controls.getByRole("slider", { name: /^GPS shift/ }))).toBe(1);
});
