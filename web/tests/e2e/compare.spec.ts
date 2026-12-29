/** The same recording through all three methods, side by side. */
import { IDENTITY } from "../../src/ui/identity.ts";
import { expect, rgb, test } from "./lab-page.ts";

const METHODS = ["dr", "ekf", "gated"] as const;

test("three panes, each with only its own estimate", async ({ lab, page }) => {
  await lab.open("compare");
  await lab.preset("dropout");
  await lab.seek(38);
  const stage = page.locator(".stage");
  await expect(stage).toHaveAttribute("data-panes", "3");
  const box = (await stage.boundingBox())!;
  const colors = METHODS.map((id) => rgb(IDENTITY[id].onTarmac));

  for (const [i, id] of METHODS.entries()) {
    const head = page.getByRole("region", { name: IDENTITY[id].name, exact: true });
    await expect(head).toBeVisible();
    const at = (await head.boundingBox())!;
    expect(Math.floor((at.x + at.width / 2 - box.x) / (box.width / 3)), `${id} header is over its pane`).toBe(i);
    const { near, colors: varied } = await lab.picture(colors, [i / 3, (i + 1) / 3]);
    expect(varied).toBeGreaterThan(40);
    expect(near[i], `${id} is drawn in its pane`).toBeGreaterThan(100);
    for (const k of [0, 1, 2]) {
      if (k !== i) expect(near[k], `${METHODS[k]} in the ${id} pane`).toBeLessThan(near[i]! * 0.05);
    }
  }
});

test("the table and headers show this run's own numbers", async ({ lab, page }) => {
  await lab.open("compare");
  await page.getByRole("group", { name: "Scenario" }).getByRole("button", { name: "Early dropout" }).click();
  await page.getByRole("button", { name: "70002", exact: true }).click();
  await lab.settled();
  await lab.seek(60);
  expect((await lab.spec()).seed).toBe(70002);
  const metrics = await lab.metrics();
  const table = page.getByRole("region", { name: "This run" }).getByRole("table");
  const row = table.getByRole("row", { name: /^Position RMSE/ }).getByRole("cell");
  await expect(row).toHaveText(METHODS.map((id) => `${metrics[id].positionRmseM.toFixed(3)}\u00a0m`));
  await expect(table.getByRole("row", { name: /^Clean fixes rejected/ }).getByRole("cell").last()).toHaveText(
    `${metrics.gated.cleanRejected} of ${metrics.gated.cleanAccepted + metrics.gated.cleanRejected}`,
  );
  for (const id of METHODS) {
    await expect(page.getByRole("region", { name: IDENTITY[id].name, exact: true })).toContainText(
      `${metrics[id].finalPositionErrorM.toFixed(2)} m`,
    );
  }
  await expect(page.getByRole("main")).toContainText("Reproduction of a recording from the M2 study, not new evidence.");
  // The published column is labelled as such and names its report.
  const study = page.getByRole("region", { name: "Position RMSE" });
  await expect(study.getByText("Published study", { exact: true })).toBeVisible();
  await expect(study.getByRole("link", { name: "docs/m2_results.md" })).toHaveAttribute(
    "href",
    "https://github.com/rzcheng/Navtrace/blob/main/docs/m2_results.md",
  );
});

test("leaving compare gives back the lab's own view settings", async ({ lab, page }) => {
  await lab.open();
  await lab.legend.getByRole("button", { name: "Show Dead reckoning" }).click();
  const { visible, followed } = await lab.state();
  const nav = page.getByRole("navigation", { name: "Main" });
  await nav.getByRole("link", { name: "Compare" }).click();
  await expect.poll(async () => (await lab.state()).visible.dr).toBe(true);
  await nav.getByRole("link", { name: "Lab", exact: true }).click();
  await expect.poll(async () => (await lab.state()).visible).toEqual(visible);
  expect((await lab.state()).followed).toBe(followed);
});

test("opened first, compare starts where the filters differ", async ({ lab, page }) => {
  await lab.open("compare");
  await lab.settled();
  const { timeS, playing, view } = await lab.state();
  expect({ timeS, playing, view }).toEqual({ timeS: 46, playing: false, view: "compare" });
  await expect(page.getByRole("group", { name: "Scenario" }).getByRole("button", { name: "Early dropout" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  // The way on is the case in which the gate has the opposite effect.
  await page.getByRole("button", { name: "Sustained GPS offset" }).last().click();
  await lab.settled();
  await expect(page.getByRole("button", { name: "Early dropout + offset return" }).last()).toBeVisible();
});

test("compare names the study whose recording it repeats", async ({ lab, page }) => {
  await lab.open("compare");
  const note = page.locator(".compare-note");
  await lab.preset("dropout", 81001);
  await expect(note).toContainText("Reproduction of a recording from the M3 study");
  await expect(note.getByRole("link")).toHaveAttribute("href", /\/docs\/m3_results\.md$/);
  await lab.preset("spikes", 81001);
  await expect(note).not.toContainText("study");
});

test("compare keeps the tour's moment, but not over the visitor's own run", async ({ lab, page }) => {
  await lab.open("tour");
  await lab.settled();
  const nav = page.getByRole("navigation", { name: "Main" });
  await nav.getByRole("link", { name: "Compare" }).click();
  await expect.poll(async () => (await lab.state()).view).toBe("compare");
  expect((await lab.spec()).seed).toBe(70002);

  await lab.preset("spikes");
  const own = await lab.spec();
  await nav.getByRole("link", { name: "Guided tour" }).click();
  await expect.poll(async () => (await lab.spec()).seed).toBe(70002);
  await nav.getByRole("link", { name: "Compare" }).click();
  await expect.poll(() => lab.spec()).toEqual(own);
});

test("the whole error chart shows above the timeline, and each chart carries the tag", async ({ lab, page }) => {
  for (const [width, height] of [
    [1440, 900],
    [1440, 800],
    [1920, 1080],
  ] as const) {
    await page.setViewportSize({ width, height });
    await lab.open("compare");
    await lab.preset("nominal");
    const chart = page.locator('.compare-chart[data-for="error"]');
    const dock = await lab.timeline.boundingBox();
    await expect
      .poll(async () => {
        const box = (await chart.boundingBox())!;
        return box.y + box.height - dock!.y;
      }, `${width} by ${height}`)
      .toBeLessThanOrEqual(0);
  }
  for (const chart of await page.locator(".compare-chart").all()) {
    await expect(chart.getByText("Live demo", { exact: true })).toBeVisible();
  }
});
