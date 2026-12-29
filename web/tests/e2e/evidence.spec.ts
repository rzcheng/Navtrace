/** The published results: the chart comes first and every section names its source. */
import { expect, test } from "./lab-page.ts";

test("the first chart is in view on a laptop without scrolling", async ({ lab, page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await lab.open("evidence");
  await expect(page.getByRole("listbox", { name: "Position RMSE by GPS case and method" })).toBeInViewport({ ratio: 1 });
});

test("each study carries its tag, its report and its numbers as a table", async ({ lab, page }) => {
  await lab.open("evidence");
  for (const [name, report] of [
    ["GPS faults", "m2_results.md"],
    ["Ten seeds, seven conditions", "m3_results.md"],
    ["A 20 second outage, no faulty fixes", "long_outage_results.md"],
  ] as const) {
    const section = page.getByRole("region", { name, exact: true });
    await expect(section.getByText("Published study", { exact: true })).toHaveCount(1);
    await expect(section.getByRole("link", { name: `docs/${report}` })).toHaveCount(1);
    await section.getByText("Numbers as a table").click();
    await expect(section.getByRole("table").first()).toBeVisible();
  }
});

test("a phone shows the opened tables whole", async ({ lab, page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await lab.open("evidence");
  for (const summary of await page.getByText("Numbers as a table").all()) await summary.click();
  const tables = page.getByRole("region", { name: /^Table: / });
  await expect(tables).toHaveCount(4);
  const hidden = await tables.evaluateAll((boxes) => boxes.map((box) => box.scrollWidth - box.clientWidth));
  expect(hidden).toEqual([0, 0, 0, 0]);
});
