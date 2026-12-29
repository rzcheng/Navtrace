/** Finds a clear spot for each sign. Plain numbers in CSS pixels, no three.js. */

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** What one pane has on screen this frame, for signs to keep clear of. */
export interface Board {
  /** Robots, estimate markers and marks that a sign must not cover. */
  markers: Box[];
  /** Signs already placed, most important first. */
  signs: Box[];
}

/** Signs keep this far from every other sign and marker. */
export const CLEAR_PX = 4;
/** Extra distance of the spots that need a leader line. */
const REACHES = [0, 28, 52] as const;

export function covers(a: Box, b: Box, gap = 0): boolean {
  return a.left < b.right + gap && b.left < a.right + gap && a.top < b.bottom + gap && b.top < a.bottom + gap;
}

const CORNERS = [
  [1, -1],
  [-1, -1],
  [1, 1],
  [-1, 1],
] as const;

/**
 * Every spot for a sign beside a marker, best first: against it, then further
 * out, where the corners are used as well.
 */
export function spotsAround(marker: Box, width: number, height: number, first: "above" | "below"): Box[] {
  const x = (marker.left + marker.right) / 2;
  const y = (marker.top + marker.bottom) / 2;
  const box = (left: number, top: number): Box => ({ left, top, right: left + width, bottom: top + height });
  return REACHES.flatMap((reach) => {
    const gap = CLEAR_PX + 1 + reach;
    const above = box(x - width / 2, marker.top - gap - height);
    const below = box(x - width / 2, marker.bottom + gap);
    const spots = [
      ...(first === "above" ? [above, below] : [below, above]),
      box(marker.right + gap, y - height / 2),
      box(marker.left - gap - width, y - height / 2),
    ];
    if (reach > 0) {
      for (const [side, down] of CORNERS) {
        const out = CLEAR_PX + 0.7 * reach;
        spots.push(
          box(
            side > 0 ? marker.right + out : marker.left - out - width,
            down > 0 ? marker.bottom + out : marker.top - out - height,
          ),
        );
      }
    }
    return spots;
  });
}

/** Slides a box into an area, or returns it as it is when it does not fit. */
export function slideInto(box: Box, area: Box): Box {
  const [width, height] = [box.right - box.left, box.bottom - box.top];
  const left = Math.max(area.left, Math.min(area.right - width, box.left));
  const top = Math.max(area.top, Math.min(area.bottom - height, box.top));
  return { left, top, right: left + width, bottom: top + height };
}

export const isClear = (box: Box, board: Board) =>
  ![...board.markers, ...board.signs].some((other) => covers(box, other, CLEAR_PX));

/**
 * Index of the best spot, or -1 when the sign fits nowhere. A sign may cover a
 * marker as a last resort, but never another sign.
 */
export function pickSpot(spots: readonly Box[], board: Board): number {
  const clear = spots.findIndex((spot) => isClear(spot, board));
  if (clear >= 0) return clear;
  return spots.findIndex((spot) => !board.signs.some((sign) => covers(spot, sign, CLEAR_PX)));
}
