import { describe, expect, it } from "vitest";
import { layoutPanes } from "../../src/scene/stage.ts";

describe("splitting the stage into panes", () => {
  it("never makes a pane that the 148 px compare sign would cover", () => {
    for (const width of [720, 768, 800, 1099]) {
      const panes = layoutPanes(3, width, 412);
      expect(new Set(panes.map((pane) => pane.x)).size, `${width} px wide`).toBe(3);
      for (const { height } of panes) expect(height - 148).toBeGreaterThan(200);
    }
  });

  it("still stacks the panes on a phone, where the signs are 88 px", () => {
    for (const width of [360, 390, 719]) {
      const panes = layoutPanes(3, width, 520);
      expect(new Set(panes.map((pane) => pane.y)).size, `${width} px wide`).toBe(3);
    }
  });

  it("fills the stage and keeps a gap between panes", () => {
    const panes = layoutPanes(3, 1440, 414);
    expect(panes[0]!.x).toBe(0);
    expect(panes[2]!.x + panes[2]!.width).toBeCloseTo(1440, 9);
    expect(panes[1]!.x - panes[0]!.x - panes[0]!.width).toBeCloseTo(4, 9);
  });

  it("still draws something on a very short stage", () => {
    expect(layoutPanes(3, 300, 100)).toHaveLength(3);
  });
});
