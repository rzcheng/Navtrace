import { describe, expect, it } from "vitest";
import type { GpsDecisions } from "../../src/core/contract.ts";
import { GPS_STATUS } from "../../src/core/contract.ts";
import type { Fault } from "../../src/ui/timeline-model.ts";
import { assignRows, clockText, decisionsByFix, describeDecisions, neighbourFix, shiftFault } from "../../src/ui/timeline-model.ts";

const s = (seconds: number) => Math.round(seconds * 1e6);
const outage = (from: number, to: number): Fault => ({ kind: "outage", startUs: s(from), endUs: s(to) });

describe("clock text", () => {
  it("rounds down, so an event is never shown early", () => {
    expect([39.99, 40, 1.99, 0, 60].map(clockText)).toEqual(["39.9", "40.0", "1.9", "0.0", "60.0"]);
  });

  it("shows every tenth of a second as itself", () => {
    for (let i = 0; i <= 600; i++) expect(clockText(i / 10)).toBe((i / 10).toFixed(1));
    expect(clockText(8.2 - 1e-9)).toBe("8.2");
  });
});

describe("editing a block", () => {
  it("moves on the 0.2 s grid and keeps its length at the ends", () => {
    expect(shiftFault(outage(10, 14), "move", s(1.13))).toEqual(outage(11.2, 15.2));
    expect(shiftFault(outage(10, 14), "move", s(-30))).toEqual(outage(0, 4));
    expect(shiftFault(outage(10, 14), "move", s(90))).toEqual(outage(56, 60));
  });

  it("never shrinks below one fix", () => {
    expect(shiftFault(outage(10, 14), "start", s(9))).toEqual(outage(13.8, 14));
    expect(shiftFault(outage(10, 14), "end", s(-9))).toEqual(outage(10, 10.2));
  });

  it("puts overlapping blocks on separate rows and reuses free ones", () => {
    expect(assignRows([outage(0, 10), outage(5, 8), outage(8, 12), outage(10, 20)])).toEqual([0, 1, 1, 0]);
  });
});

describe("decision strips", () => {
  const { ACCEPTED, REJECTED } = GPS_STATUS;
  // Fixes at 0, 0.2 and 1.0 s; the ones between were lost.
  const gps = {
    count: 3,
    tUs: Float64Array.of(0, s(0.2), s(1)),
    status: Uint8Array.of(ACCEPTED, REJECTED, ACCEPTED),
  } as GpsDecisions;

  it("lines decisions up with the nominal fixes", () => {
    const status = decisionsByFix(gps);
    expect([...status.slice(0, 7)]).toEqual([ACCEPTED, REJECTED, 0, 0, 0, ACCEPTED, 0]);
    expect(describeDecisions(status)).toBe("2 GPS fixes accepted, 1 rejected, 298 missing. Rejected at 0.2 s.");
  });

  it("steps between fixes that arrived", () => {
    expect(neighbourFix(gps, 0.2, 1)).toBe(1);
    expect(neighbourFix(gps, 0.2, -1)).toBe(0);
    expect(neighbourFix(gps, 1, 1)).toBeNull();
  });
});
