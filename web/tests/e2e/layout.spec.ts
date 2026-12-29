/** Phone and desktop: nothing spills sideways and axe finds no serious problem. */
import { AxeBuilder } from "@axe-core/playwright";
import { VIEWS, expect, test } from "./lab-page.ts";

/** Axe brings its own copy of the Playwright types; the page is the same one. */
type AxePage = ConstructorParameters<typeof AxeBuilder>[0]["page"];

const SIZES = [
  { name: "phone", width: 390, height: 844 },
  { name: "desktop", width: 1440, height: 900 },
] as const;

/** How far the page can be pushed sideways, and what sticks out. */
function overflow() {
  const width = document.documentElement.clientWidth;
  window.scrollTo(200, 0);
  const moved = window.scrollX;
  window.scrollTo(0, 0);
  const scrollsInside = (node: Element | null): boolean => {
    for (let n = node; n && n !== document.body; n = n.parentElement) {
      if (/auto|scroll|hidden|clip/.test(getComputedStyle(n).overflowX)) return true;
    }
    return false;
  };
  const spilling = [...document.querySelectorAll("body *")]
    .filter((node) => {
      const { right, width: w } = node.getBoundingClientRect();
      return w > 0 && right > width + 1 && !scrollsInside(node.parentElement);
    })
    .map((node) => `${node.tagName.toLowerCase()}.${node.getAttribute("class") ?? ""}`);
  return { moved, extra: document.documentElement.scrollWidth - width, spilling: spilling.slice(0, 8) };
}

for (const { name, width, height } of SIZES) {
  for (const { id } of VIEWS) {
    test(`${id} fits and is accessible on a ${name}`, async ({ lab, page }) => {
      await page.setViewportSize({ width, height });
      await lab.open(id);
      if (id === "learn") await lab.loadSections();
      else if (id !== "evidence") await lab.stageStill();
      await page.evaluate(() => document.fonts.ready);
      expect(await page.evaluate(overflow)).toEqual({ moved: 0, extra: 0, spilling: [] });

      await lab.atRest();
      const { violations } = await new AxeBuilder({ page: page as unknown as AxePage }).analyze();
      const bad = violations
        .filter(({ impact }) => impact === "serious" || impact === "critical")
        .map(({ id, nodes }) => `${id}: ${nodes.map((n) => n.target.join(" ")).join(" | ")}`);
      expect(bad).toEqual([]);
    });
  }
}

for (const id of ["lab", "compare", "tour"] as const) {
  test(`${id} fills a desktop window without a second scroll bar`, async ({ lab, page }) => {
    await lab.open(id);
    await lab.stageStill();
    expect(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBe(0);
  });
}

for (const { id } of VIEWS) {
  test(`${id} does not spill on the narrowest phone or a wide screen`, async ({ lab, page }) => {
    await lab.open(id);
    if (id === "learn") await lab.loadSections();
    for (const width of [360, 1920]) {
      await page.setViewportSize({ width, height: 800 });
      await expect.poll(() => page.evaluate(overflow), `at ${width}px`).toEqual({ moved: 0, extra: 0, spilling: [] });
    }
  });
}
