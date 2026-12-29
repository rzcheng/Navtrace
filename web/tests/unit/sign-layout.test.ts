import { describe, expect, it } from "vitest";
import type { Board, Box } from "../../src/scene/sign-layout.ts";
import { CLEAR_PX, covers, isClear, pickSpot, slideInto, spotsAround } from "../../src/scene/sign-layout.ts";

const box = (left: number, top: number, width: number, height: number): Box => ({
  left,
  top,
  right: left + width,
  bottom: top + height,
});
const marker = box(200, 200, 40, 40);

describe("placing signs", () => {
  it("offers above, below, right and left before any spot that needs a leader line", () => {
    const [above, below, right, left] = spotsAround(marker, 100, 22, "above");
    expect(above!.bottom).toBeLessThan(marker.top);
    expect(below!.top).toBeGreaterThan(marker.bottom);
    expect(right!.left).toBeGreaterThan(marker.right);
    expect(left!.right).toBeLessThan(marker.left);
  });

  it("keeps every offered spot clear of its own marker", () => {
    for (const first of ["above", "below"] as const) {
      for (const spot of spotsAround(marker, 180, 22, first)) expect(covers(spot, marker, CLEAR_PX)).toBe(false);
    }
  });

  it("finds a clear spot for five signs around robots that stand together", () => {
    const markers = [marker, box(215, 195, 40, 40), box(190, 210, 40, 40), box(230, 215, 40, 40)];
    const board: Board = { markers, signs: [] };
    for (const [i, own] of [...markers, marker].entries()) {
      const spots = spotsAround(own, 150, 22, i === 0 ? "above" : "below");
      const spot = spots[pickSpot(spots, board)]!;
      expect(isClear(spot, board)).toBe(true);
      board.signs.push(spot);
    }
  });

  it("covers a marker rather than another sign, and gives up when signs fill everything", () => {
    const spots = [box(0, 0, 50, 22)];
    expect(pickSpot(spots, { markers: [box(10, 0, 10, 10)], signs: [] })).toBe(0);
    expect(pickSpot(spots, { markers: [], signs: [box(10, 0, 10, 10)] })).toBe(-1);
  });

  it("slides a sign back into the free part of the pane", () => {
    expect(slideInto(box(-30, 500, 100, 22), box(6, 6, 300, 400))).toEqual(box(6, 384, 100, 22));
  });
});
