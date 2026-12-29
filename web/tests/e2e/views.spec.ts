/** Every view opens, by its link and by its address, without a single error. */
import { VIEWS, expect, test } from "./lab-page.ts";

for (const { id, link, title } of VIEWS) {
  test(`${id} opens from its address`, async ({ lab, page }) => {
    await lab.open(id);
    expect((await lab.state()).view).toBe(id);
    await expect(page).toHaveTitle(title);
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { level: 1 })).toHaveCount(1);
    await expect(main.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Main" }).locator("[aria-current=page]")).toHaveText(link);
    await expect(main.getByRole("alert").filter({ visible: true })).toHaveCount(0);
    // A view that is only a heading has not really opened.
    expect((await main.innerText()).trim().split(/\s+/).length).toBeGreaterThan(40);
    // Numbers always say whether they are a demo or a published result.
    const tag = main.getByText(id === "evidence" ? "Published study" : "Live demo", { exact: true });
    await expect(tag.filter({ visible: true }).first()).toBeVisible();
  });
}

test("the links go through every view and the back button returns", async ({ lab, page }) => {
  await lab.open("");
  expect((await lab.state()).view).toBe("lab");
  const nav = page.getByRole("navigation", { name: "Main" });
  for (const { id, link, title } of [...VIEWS.slice(1), VIEWS[0]!]) {
    await nav.getByRole("link", { name: link, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`#${id}$`));
    await expect(page).toHaveTitle(title);
    await expect(nav.getByRole("link", { name: link, exact: true })).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toBeVisible();
    await lab.settled();
  }
  await page.goBack();
  await expect(page).toHaveTitle("Evidence | NavTrace Lab");
  // One view at a time: the ones left behind are really gone.
  await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toHaveCount(1);
  await expect(page.locator("canvas.stage-canvas")).toHaveCount(0);
});

test("published numbers name the report they come from", async ({ lab, page }) => {
  await lab.open("evidence");
  const hrefs = await page
    .getByRole("main")
    .locator("a[href*='github.com']")
    .evaluateAll((links) => links.map((a) => (a as HTMLAnchorElement).href));
  const reports = hrefs.filter((href) => href.startsWith("https://github.com/rzcheng/Navtrace/blob/main/docs/"));
  expect(reports.some((href) => href.endsWith("/m2_results.md"))).toBe(true);
  expect(reports.some((href) => href.endsWith("/m3_results.md"))).toBe(true);
});

test("without WebGL the filter, controls and timeline still work", async ({ lab, page }) => {
  await page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, ...rest: unknown[]) {
      return kind.startsWith("webgl") ? null : Reflect.apply(original, this, [kind, ...rest]);
    } as typeof original;
  });
  await lab.open();
  await expect(page.getByText("The 3D view cannot start here")).toBeVisible();
  await lab.preset("nominal");
  await lab.seek(10);
  await lab.controls.getByRole("button", { name: "Drop GPS" }).click();
  await lab.settled();
  expect((await lab.spec()).outages).toHaveLength(1);
});
