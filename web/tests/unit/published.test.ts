import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as published from "../../src/data/published.ts";
import type { DocName, Published } from "../../src/data/published.ts";

const { M2_RMSE, M2_GATE, M2_FAILURE, M3_STRESS, LONG_NEES, SHIFTS, STATEMENTS } = published;

const cache = new Map<string, string>();
function readDoc(name: DocName): string {
  let text = cache.get(name);
  if (text === undefined) {
    text = readFileSync(new URL(`../../../docs/${name}`, import.meta.url), "utf8");
    cache.set(name, text);
  }
  return text;
}

const isPublished = (v: unknown): v is Published =>
  typeof v === "object" && v !== null && "value" in v && "quote" in v && "doc" in v;

/** Walks every export, so a number added later is checked without extra work. */
function collect(node: unknown, path: string, out: [string, Published][]): [string, Published][] {
  if (isPublished(node)) out.push([path, node]);
  else if (Array.isArray(node)) node.forEach((v, i) => collect(v, `${path}[${i}]`, out));
  else if (typeof node === "object" && node !== null)
    for (const [key, v] of Object.entries(node)) collect(v, path ? `${path}.${key}` : key, out);
  return out;
}

const NUMBER = /\d*\.\d+|\d+/g;
const numbers = (text: string) => text.match(NUMBER) ?? [];

/** The body rows of the first table whose header line starts with `header`. */
function table(doc: DocName, header: string): string[][] {
  const lines = readDoc(doc).split("\n");
  const start = lines.findIndex((line) => line.startsWith(header));
  expect(start, `table "${header}" in ${doc}`).toBeGreaterThanOrEqual(0);
  const rows: string[][] = [];
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith("|")) break;
    rows.push(line.split("|").slice(1, -1).map((cell) => cell.trim()));
  }
  return rows;
}

const texts = (...items: Published[]) => items.map((n) => n.text);

describe("published numbers", () => {
  const all = collect({ ...published }, "", []);

  it("finds the quoted numbers", () => {
    expect(all.length).toBeGreaterThan(100);
  });

  it.each(all)("%s is quoted exactly", (_path, n) => {
    expect(readDoc(n.doc).includes(n.quote), `"${n.quote}" is not in docs/${n.doc}`).toBe(true);
    expect(numbers(n.quote)).toContain(n.text);
    expect(n.value).toBe(Number(n.text));
    expect(Number.isFinite(n.value)).toBe(true);
  });

  it.each(Object.entries(STATEMENTS))("statement %s is still in its report", (_name, s) => {
    expect(readDoc(s.doc).includes(s.quote), `"${s.quote}" is not in docs/${s.doc}`).toBe(true);
  });

  it.each(Object.entries(SHIFTS))("the %s shift is quoted exactly", (_name, s) => {
    expect(readDoc(s.doc).includes(s.quote), `"${s.quote}" is not in docs/${s.doc}`).toBe(true);
    expect(s.quote.match(/\(-?\d+,-?\d+\)/g)).toEqual(s.points);
  });
});

// A number can sit in the right row but the wrong column, so compare by cell.
describe("published tables", () => {
  const range = (r: published.PublishedRange) => texts(r.median, r.low, r.high);
  const pair = (c: published.PublishedCount | null) => (c ? texts(c.count, c.total) : ["0"]);

  it("matches the M2 error table", () => {
    const rows = table("m2_results.md", "| Case | Dead reckoning | Basic EKF | Gated EKF |");
    expect(M2_RMSE.map((r) => [range(r.dr), range(r.ekf), range(r.gated)])).toEqual(
      rows.map((cells) => cells.slice(1).map(numbers)),
    );
  });

  it("matches the M2 gate table", () => {
    const rows = table("m2_results.md", "| Case | Injected fixes rejected by gate |");
    expect(M2_GATE.map((r) => [pair(r.injected), pair(r.clean)])).toEqual(
      rows.map((cells) => cells.slice(1).map(numbers)),
    );
  });

  it("matches the M2 failure table", () => {
    const rows = table("m2_results.md", "| Seed | Offset fixes accepted / 25 |");
    expect(M2_FAILURE.map((r) => texts(r.seed, r.offsetAccepted, r.nisAtReturn, r.gatedFinal, r.ekfFinal))).toEqual(rows);
  });

  it("matches the M3 stress table", () => {
    const rows = table("m3_results.md", "| Condition | Basic EKF RMSE | Gated EKF RMSE |");
    expect(
      M3_STRESS.map((r) => [r.label, range(r.ekf), range(r.gated), r.settled ? texts(r.settled.ekf, r.settled.gated) : []]),
    ).toEqual(rows.map((cells) => [cells[0], ...cells.slice(1).map(numbers)]));
  });

  it("matches the long outage table", () => {
    const rows = table("long_outage_results.md", "| Case / phase | Time (s) |");
    const name = { both: "Both", dropout: "Dropout", nominal: "Nominal" };
    const phase = { "before GPS": "pre-GPS", "after GPS": "post-event" };
    expect(
      LONG_NEES.map((p) => [`${name[p.case]}, ${phase[p.phase]}`, p.timeS.text, p.positionNees.text, `${p.inside.count.text}/${p.inside.total.text}`]),
    ).toEqual(rows.map((cells) => [cells[0], cells[1], cells[2], cells[4]]));
  });
});

// The drawings beside the case names come from the files the studies ran on.
describe("fault patterns", () => {
  interface Scenario {
    family?: string;
    outage_us: [number, number] | null;
    offsets: { start_us: number; end_us: number }[];
  }
  const scenarios = (file: string): Scenario[] =>
    JSON.parse(readFileSync(new URL(`../../../scenarios/${file}`, import.meta.url), "utf8")).scenarios;
  const drawn = ({ outage_us, offsets }: Scenario) => [
    ...(outage_us ? [{ kind: "off", fromS: outage_us[0] / 1e6, toS: outage_us[1] / 1e6 }] : []),
    ...offsets.map((o) => ({ kind: "shifted", fromS: o.start_us / 1e6, toS: o.end_us / 1e6 })),
  ];

  it("matches the M2 scenarios", () => {
    expect(M2_RMSE.map((r) => r.pattern.gps)).toEqual(scenarios("gps_faults.json").map(drawn));
  });

  it("matches the M3 scenarios", () => {
    const runs = scenarios("consistency.json");
    expect(M3_STRESS.map((r) => r.pattern.gps)).toEqual(runs.map(drawn));
    // m3_protocol.md: the robot moves for 0.2 s, then is "stationary through 20 s".
    expect(M3_STRESS.map((r) => r.pattern.stillS ?? null)).toEqual(
      runs.map((run) => (run.family === "weak_start" ? [0.2, 20] : null)),
    );
  });
});
