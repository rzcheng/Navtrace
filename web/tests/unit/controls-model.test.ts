import { describe, expect, it } from "vitest";
import { addOffset, describeOffset, dropGps, isSeed, nextFixUs, randomSeed } from "../../src/ui/controls-model.ts";

const none = { outages: [], offsets: [] };
const s = (seconds: number) => Math.round(seconds * 1e6);

describe("fault buttons", () => {
  it("start at the first fix strictly after the playhead", () => {
    expect(nextFixUs(19.9)).toBe(s(20));
    expect(nextFixUs(20)).toBe(s(20.2));
    // A playhead a hair before a fix still counts as being on it.
    expect(nextFixUs(20 - 1e-9)).toBe(s(20.2));
  });

  it("joins outages that touch and leaves the input alone", () => {
    const first = dropGps(none, s(10), 5).faults!;
    const second = dropGps(first, s(15), 5).faults!;
    expect(first.outages).toEqual([{ startUs: s(10), endUs: s(15) }]);
    expect(second.outages).toEqual([{ startUs: s(10), endUs: s(20) }]);
  });

  it("stops at the end of the recording and refuses to start there", () => {
    expect(dropGps(none, s(58), 10).faults!.outages).toEqual([{ startUs: s(58), endUs: s(60) }]);
    expect(dropGps(none, s(60), 10).faults).toBeNull();
  });

  it("refuses faults that would change nothing", () => {
    const outage = { outages: [{ startUs: s(10), endUs: s(20) }], offsets: [] };
    expect(dropGps(outage, s(12), 3).faults).toBeNull();
    expect(addOffset(outage, s(12), "one fix", 5, 0).faults).toBeNull();
  });

  it("cuts an older offset where a new one lands", () => {
    const long = { outages: [], offsets: [{ startUs: s(10), endUs: s(20), dx: 1, dy: 0 }] };
    expect(addOffset(long, s(12), "one fix", 9, 9).faults!.offsets).toEqual([
      { startUs: s(10), endUs: s(12), dx: 1, dy: 0 },
      { startUs: s(12.2), endUs: s(20), dx: 1, dy: 0 },
      { startUs: s(12), endUs: s(12.2), dx: 9, dy: 9 },
    ]);
  });
});

describe("fault messages", () => {
  const spike = addOffset(none, s(3.2), "one fix", 12, -8);

  it("name the fault and its time", () => {
    expect(spike.message).toBe("Spike added at 3.2 s.");
    expect(dropGps(none, s(3.2), 10).message).toBe("GPS dropped, 3.2 to 13.2 s.");
  });

  it("say when a new shift takes the place of an older one", () => {
    const offset = addOffset(spike.faults!, s(3.2), 10, 12, -8);
    expect(offset.faults!.offsets).toHaveLength(1);
    expect(offset.message).toBe("Offset added, 3.2 to 13.2 s. It replaces the older spike.");
    const again = addOffset(offset.faults!, s(5), "one fix", 3, 3);
    expect(again.message).toBe("Spike added at 5.0 s. It replaces part of the older offset.");
    expect(addOffset(again.faults!, s(3.2), 10, 1, 1).message).toBe("Offset added, 3.2 to 13.2 s. It replaces 3 older shifts.");
  });
});

describe("typed values", () => {
  it("accepts only whole seeds the generator can take", () => {
    expect([0, 70001, Number.MAX_SAFE_INTEGER].every(isSeed)).toBe(true);
    expect([-1, 1.5, NaN, Infinity, 2 ** 53].some(isSeed)).toBe(false);
  });

  it("keeps new demo seeds away from every study seed", () => {
    for (let i = 0; i < 200; i++) {
      const seed = randomSeed(5);
      expect(seed).not.toBe(5);
      expect(seed).toBeGreaterThanOrEqual(1);
      expect(seed).toBeLessThanOrEqual(9999);
    }
  });

  it("names the direction with east as +x and north as +y", () => {
    expect(describeOffset(3, 0)).toBe("3.0 m to the east");
    expect(describeOffset(0, 2)).toBe("2.0 m to the north");
    expect(describeOffset(-1, 0)).toBe("1.0 m to the west");
    expect(describeOffset(3, -4)).toBe("5.0 m to the south-east");
    expect(describeOffset(0, 0)).toBe("0 m");
  });
});
