/** The explainers load, and each of their controls changes what they show. */
import { expect, test } from "./lab-page.ts";

test("every explainer loads and says where its numbers come from", async ({ lab, page }) => {
  await lab.open("learn");
  await lab.loadSections();
  const articles = page.getByRole("main").getByRole("article");
  await expect(articles).toHaveCount(4);
  for (const article of await articles.all()) {
    await expect(article.getByRole("heading", { level: 2 })).toBeVisible();
    await expect(article.getByText("Live demo", { exact: true }).first()).toBeVisible();
    // The equations wait in one closed drawer.
    const drawer = article.getByRole("group").filter({ has: page.getByText("Equations", { exact: true }) });
    await expect(drawer).toHaveCount(1);
    await expect(drawer).not.toHaveAttribute("open");
    await article.getByText("Equations", { exact: true }).click();
    await expect(drawer).toHaveAttribute("open");
  }
  await expect(page.getByRole("main").getByRole("alert").filter({ visible: true })).toHaveCount(0);
});

test("every slider in the explainers changes the words beside it", async ({ lab, page }) => {
  await lab.open("learn");
  await lab.loadSections();
  const articles = await page.getByRole("main").getByRole("article").all();
  let sliders = 0;
  for (const article of articles) {
    for (const slider of await article.getByRole("slider").all()) {
      const name = (await slider.getAttribute("aria-label")) ?? (await slider.getAttribute("id")) ?? "slider";
      await slider.press("Home");
      const low = await article.innerText();
      for (let i = 0; i < 8; i++) await slider.press("ArrowRight");
      await expect.poll(() => article.innerText(), name).not.toBe(low);
      sliders++;
    }
  }
  expect(sliders).toBeGreaterThanOrEqual(articles.length);
});
