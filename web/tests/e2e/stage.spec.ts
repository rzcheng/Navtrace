/** What the 3D view really draws, read back from the canvas. */
import { IDENTITY } from "../../src/ui/identity.ts";
import type { PathId } from "../../src/core/contract.ts";
import { expect, rgb, test } from "./lab-page.ts";

const ESTIMATES = ["dr", "ekf", "gated"] as const;
const COLORS = ESTIMATES.map((id) => rgb(IDENTITY[id].onTarmac));

for (const view of ["lab", "compare", "tour"] as const) {
  test(`the ${view} canvas shows a varied picture that changes with time`, async ({ lab }) => {
    await lab.open(view);
    // The first tour step frames the start of the track, and stays there.
    const [early, late] = view === "tour" ? [0.5, 1.9] : [5, 35];
    if (view !== "tour") await lab.preset("dropout");
    await lab.seek(late);
    const later = await lab.picture();
    expect(later.width * later.height).toBeGreaterThan(100_000);
    expect(later.colors).toBeGreaterThan(60);
    expect(later.largestShare).toBeLessThan(0.95);
    await lab.seek(early);
    expect((await lab.picture()).hash).not.toBe(later.hash);
  });
}

test("each path can be hidden and shown again", async ({ lab }) => {
  await lab.open();
  // At the end of this recording the three estimates are far apart.
  await lab.preset("dropout_offset", 70002);
  await lab.seek(60);
  const all = await lab.picture(COLORS);
  for (const count of all.near) expect(count).toBeGreaterThan(100);

  for (const [i, id] of ESTIMATES.entries()) {
    const toggle = lab.legend.getByRole("button", { name: `Show ${IDENTITY[id].name}` });
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect((await lab.state()).visible[id]).toBe(false);
    const { near } = await lab.picture(COLORS);
    expect(near[i], `${id} still drawn`).toBeLessThan(all.near[i]! * 0.1);
    await toggle.click();
    expect((await lab.state()).visible[id]).toBe(true);
    expect((await lab.picture(COLORS)).near[i], `${id} is back`).toBeGreaterThan(100);
  }

  const truth = lab.legend.getByRole("button", { name: "Show Truth" });
  const before = await lab.picture();
  await truth.click();
  expect((await lab.state()).visible).toEqual({ truth: false, dr: true, ekf: true, gated: true } satisfies Record<PathId, boolean>);
  expect((await lab.picture()).hash).not.toBe(before.hash);
});

test("ellipses, GPS fixes and cameras change the picture", async ({ lab }) => {
  await lab.open();
  await lab.preset("dropout");
  await lab.seek(38);
  const more = lab.legend.getByRole("button", { name: "Show all view options" });
  if (await more.isVisible()) await more.click();
  let last = (await lab.picture()).hash;
  for (const [name, key] of [
    ["95% ellipses", "showEllipses"],
    ["GPS fixes", "showGps"],
  ] as const) {
    const toggle = lab.legend.getByRole("button", { name });
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await toggle.click();
    expect((await lab.state())[key]).toBe(false);
    const { hash } = await lab.picture();
    expect(hash, name).not.toBe(last);
    last = hash;
  }
  const cameras = lab.legend.getByRole("group", { name: "Camera" }).getByRole("button");
  await expect(cameras).toHaveCount(3);
  for (const i of [1, 2, 0]) {
    await cameras.nth(i).click();
    await expect(cameras.nth(i)).toHaveAttribute("aria-pressed", "true");
    const { hash } = await lab.picture();
    expect(hash).not.toBe(last);
    last = hash;
  }
});

test("the open legend counts as covered where it stays open", async ({ lab, page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await lab.open();
  const legend = (await lab.legend.boundingBox())!;
  const inset = page.locator(".lab-stage");
  const left = () => inset.evaluate((node) => parseFloat(node.style.getPropertyValue("--stage-inset-left")));
  await expect.poll(left).toBe(Math.round(legend.x + legend.width));
  await lab.legend.getByRole("button", { name: "Close view options" }).click();
  await expect.poll(left).toBeLessThan(legend.x + 1);
});
