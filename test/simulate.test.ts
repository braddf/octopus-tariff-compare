import { describe, expect, it } from "vitest";
import { rateAt, simulateTariff, shiftPeakLoad, usageProfile } from "../src/core/simulate.ts";
import type { ConsumptionReading, RateInterval, TariffRates } from "../src/core/types.ts";

const HH = 30 * 60 * 1000;

function readings(startIso: string, kwhs: number[]): ConsumptionReading[] {
  const start = Date.parse(startIso);
  return kwhs.map((kwh, i) => ({
    startMs: start + i * HH,
    endMs: start + (i + 1) * HH,
    kwh,
  }));
}

function flatTariff(pencePerKwh: number, standingPence: number): TariffRates {
  const open: RateInterval = {
    validFromMs: 0,
    validToMs: Number.POSITIVE_INFINITY,
    pencePerUnitIncVat: pencePerKwh,
  };
  return {
    productCode: "TEST",
    tariffCode: "E-1R-TEST-K",
    fuel: "electricity",
    displayName: "Test flat",
    unitRates: [open],
    standingCharges: [{ ...open, pencePerUnitIncVat: standingPence }],
  };
}

describe("rateAt", () => {
  const intervals: RateInterval[] = [
    { validFromMs: 0, validToMs: 100, pencePerUnitIncVat: 10 },
    { validFromMs: 100, validToMs: 200, pencePerUnitIncVat: 20 },
    { validFromMs: 300, validToMs: Number.POSITIVE_INFINITY, pencePerUnitIncVat: 30 },
  ];
  it("finds the covering interval", () => {
    expect(rateAt(intervals, 50)?.pencePerUnitIncVat).toBe(10);
    expect(rateAt(intervals, 100)?.pencePerUnitIncVat).toBe(20);
    expect(rateAt(intervals, 199)?.pencePerUnitIncVat).toBe(20);
    expect(rateAt(intervals, 5000)?.pencePerUnitIncVat).toBe(30);
  });
  it("returns undefined in gaps", () => {
    expect(rateAt(intervals, 250)).toBeUndefined();
  });
});

describe("simulateTariff", () => {
  it("computes unit cost + one standing charge per day", () => {
    // 4 half-hours of 1 kWh on a single winter day (UTC == local)
    const r = readings("2025-01-15T10:00:00Z", [1, 1, 1, 1]);
    const result = simulateTariff(r, flatTariff(25, 50));
    expect(result.totalKwh).toBe(4);
    expect(result.unitCostPence).toBe(100);
    expect(result.standingChargePence).toBe(50);
    expect(result.totalPence).toBe(150);
    expect(result.unpricedReadings).toBe(0);
  });

  it("buckets months in Europe/London, not UTC", () => {
    // 2025-03-31T23:30Z is 00:30 BST on 1 April in London.
    const r = readings("2025-03-31T23:30:00Z", [2]);
    const result = simulateTariff(r, flatTariff(10, 0));
    expect([...result.monthly.keys()]).toEqual(["2025-04"]);
  });

  it("counts unpriced readings on rate gaps", () => {
    const t = flatTariff(10, 0);
    t.unitRates = [{ validFromMs: 0, validToMs: 10, pencePerUnitIncVat: 10 }];
    const r = readings("2025-01-15T10:00:00Z", [1]);
    const result = simulateTariff(r, t);
    expect(result.unpricedReadings).toBe(1);
    expect(result.unitCostPence).toBe(0);
  });
});

describe("usageProfile", () => {
  it("computes peak share against local time", () => {
    // June: BST. 16:00 local == 15:00 UTC.
    const peak = readings("2025-06-10T15:00:00Z", [3]); // 16:00–16:30 local → peak
    const offpeak = readings("2025-06-10T09:00:00Z", [1]); // 10:00 local → not peak
    const p = usageProfile([...peak, ...offpeak]);
    expect(p.totalKwh).toBe(4);
    expect(p.peakShare).toBeCloseTo(0.75);
  });
});

describe("shiftPeakLoad", () => {
  it("conserves energy and moves it to cheaper slots", () => {
    // Day with expensive peak (16:00–19:00 local, winter = UTC) and cheap night.
    const day: ConsumptionReading[] = [
      ...readings("2025-01-15T02:00:00Z", [1]), // cheap slot
      ...readings("2025-01-15T17:00:00Z", [2]), // peak slot
    ];
    const tariff = flatTariff(0, 0);
    tariff.unitRates = [
      { validFromMs: 0, validToMs: Date.parse("2025-01-15T10:00:00Z"), pencePerUnitIncVat: 5 },
      {
        validFromMs: Date.parse("2025-01-15T10:00:00Z"),
        validToMs: Number.POSITIVE_INFINITY,
        pencePerUnitIncVat: 40,
      },
    ];
    const shifted = shiftPeakLoad(day, tariff, 0.5, 1);
    const totalBefore = day.reduce((s, r) => s + r.kwh, 0);
    const totalAfter = shifted.reduce((s, r) => s + r.kwh, 0);
    expect(totalAfter).toBeCloseTo(totalBefore);

    const before = simulateTariff(day, tariff).totalPence;
    const after = simulateTariff(shifted, tariff).totalPence;
    expect(after).toBeLessThan(before);
  });

  it("is a no-op at fraction 0", () => {
    const day = readings("2025-01-15T17:00:00Z", [2]);
    expect(shiftPeakLoad(day, flatTariff(10, 0), 0)).toBe(day);
  });
});
