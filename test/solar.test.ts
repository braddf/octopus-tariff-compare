import { describe, expect, it } from "vitest";
import { aggregateHalfHourly, totalKwh, type SolarSample } from "../src/core/solar.ts";
import { londonWallToEpoch } from "../src/core/time.ts";
import { normalizeDayRecords } from "../src/cli/solis.ts";

const sample = (epochMs: number, over: Partial<SolarSample> = {}): SolarSample => ({
  epochMs,
  pvW: 0,
  loadW: 0,
  battChargeW: 0,
  battDischargeW: 0,
  gridImportW: 0,
  gridExportW: 0,
  socPct: null,
  ...over,
});

describe("londonWallToEpoch", () => {
  it("is UTC in winter", () => {
    expect(londonWallToEpoch("2026-02-10", "12:00:00")).toBe(Date.UTC(2026, 1, 10, 12, 0, 0));
  });

  it("is UTC−1h in summer (BST)", () => {
    expect(londonWallToEpoch("2026-07-01", "12:00:00")).toBe(Date.UTC(2026, 6, 1, 11, 0, 0));
  });

  it("handles the spring-forward gap without crashing", () => {
    // 2026-03-29 01:30 London does not exist (clocks jump 01:00→02:00).
    const epoch = londonWallToEpoch("2026-03-29", "01:30:00");
    // Resolves to a nearby real instant on the same day.
    expect(Math.abs(epoch - Date.UTC(2026, 2, 29, 1, 0, 0))).toBeLessThanOrEqual(3_600_000);
  });

  it("returns one of the two valid instants in the autumn ambiguous hour", () => {
    // 2026-10-25 01:30 London happens twice: 00:30 UTC (BST) and 01:30 UTC (GMT).
    const epoch = londonWallToEpoch("2026-10-25", "01:30:00");
    expect([Date.UTC(2026, 9, 25, 0, 30), Date.UTC(2026, 9, 25, 1, 30)]).toContain(epoch);
  });
});

describe("aggregateHalfHourly", () => {
  const T0 = Date.UTC(2026, 1, 10, 12, 0, 0); // half-hour aligned

  it("integrates mean power over the half hour", () => {
    // Six 5-min samples at a steady 1200 W → 0.6 kWh.
    const samples = Array.from({ length: 6 }, (_, i) =>
      sample(T0 + i * 300_000, { pvW: 1200, loadW: 600 }),
    );
    const [hh] = aggregateHalfHourly(samples);
    expect(hh!.startMs).toBe(T0);
    expect(hh!.pvKwh).toBeCloseTo(0.6, 10);
    expect(hh!.loadKwh).toBeCloseTo(0.3, 10);
    expect(hh!.samples).toBe(6);
  });

  it("assumes gaps look like observed samples (mean, not sum)", () => {
    // Only 3 of 6 samples present at 1000 W → still 0.5 kWh, but samples=3.
    const samples = [0, 1, 2].map((i) => sample(T0 + i * 300_000, { loadW: 1000 }));
    const [hh] = aggregateHalfHourly(samples);
    expect(hh!.loadKwh).toBeCloseTo(0.5, 10);
    expect(hh!.samples).toBe(3);
  });

  it("buckets across boundaries and sorts output", () => {
    const samples = [
      sample(T0 + 1_800_000, { gridImportW: 2000 }),
      sample(T0, { gridImportW: 1000 }),
    ];
    const out = aggregateHalfHourly(samples);
    expect(out.map((h) => h.startMs)).toEqual([T0, T0 + 1_800_000]);
    expect(totalKwh(out, "importKwh")).toBeCloseTo(0.5 + 1.0, 10);
  });

  it("keeps the SOC of the last sample in the interval", () => {
    const samples = [
      sample(T0, { socPct: 40 }),
      sample(T0 + 600_000, { socPct: 45 }),
    ];
    const [hh] = aggregateHalfHourly(samples);
    expect(hh!.socPct).toBe(45);
  });
});

describe("normalizeDayRecords", () => {
  it("derives epoch from timeStr, not the cloud's zone-mangled epoch field", () => {
    // Real quirk: the cloud returned time=04:00 UTC for a UK noon sample
    // because the portal zone is UTC+8. Only timeStr is trustworthy.
    const [s] = normalizeDayRecords(
      [
        {
          time: Date.UTC(2026, 1, 10, 4, 0, 0),
          timeStr: "12:00:00",
          timeZone: 8,
          power: 1554,
          familyLoadPower: 186,
          bypassLoadPower: 14,
          batteryPowerZheng: 0,
          batteryPowerFu: 0,
          psumZheng: 1284,
          psumFu: 0,
          batteryCapacitySoc: 100,
        },
      ],
      "2026-02-10",
    );
    expect(s!.epochMs).toBe(Date.UTC(2026, 1, 10, 12, 0, 0));
    expect(s!.pvW).toBe(1554);
    expect(s!.loadW).toBe(200); // family + bypass
    expect(s!.gridExportW).toBe(1284);
    expect(s!.gridImportW).toBe(0);
    expect(s!.socPct).toBe(100);
  });
});
