import { describe, expect, it } from "vitest";
import {
  assessCoverage,
  isFlatRateTariff,
  rateAt,
  simulateTariff,
  shiftPeakLoad,
  toOpenEndedFlatTariff,
  usageProfile,
} from "../src/core/simulate.ts";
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

describe("assessCoverage", () => {
  it("refuses to call a 9-day fixed tariff annualisable — no linear scaling", () => {
    // A brand-new tariff with under two weeks of real data: exactly the
    // "£40 over 9 days" case the no-fake-scaling rule exists to block.
    const r = readings("2026-07-18T10:00:00Z", [1, 1, 1, 1]);
    const result = simulateTariff(r, flatTariff(25, 50));
    const cov = assessCoverage(result);
    expect(cov.annualisable).toBe(false);
    expect(cov.monthsFullyPriced).toBe(1);
    expect(cov.reason).toMatch(/refusing to scale/);
  });

  it("is annualisable once 12 distinct calendar months are each fully priced", () => {
    const tariff = flatTariff(20, 0);
    const allMonths = Array.from({ length: 12 }, (_, i) =>
      readings(`2025-${String(i + 1).padStart(2, "0")}-10T10:00:00Z`, [1]),
    ).flat();
    const result = simulateTariff(allMonths, tariff);
    const cov = assessCoverage(result);
    expect(cov.monthsFullyPriced).toBe(12);
    expect(cov.annualisable).toBe(true);
    expect(cov.reason).toBeUndefined();
  });

  it("a month with a partial rate-history gap doesn't count as fully priced", () => {
    const tariff = flatTariff(20, 0);
    tariff.unitRates = [{ validFromMs: 0, validToMs: Date.parse("2025-01-15T12:00:00Z"), pencePerUnitIncVat: 20 }];
    // One priced reading, one unpriced reading, same month.
    const r = [
      ...readings("2025-01-10T10:00:00Z", [1]),
      ...readings("2025-01-20T10:00:00Z", [1]),
    ];
    const result = simulateTariff(r, tariff);
    const cov = assessCoverage(result);
    expect(cov.monthsWithData).toBe(1);
    expect(cov.monthsFullyPriced).toBe(0);
    expect(cov.annualisable).toBe(false);
  });
});

describe("isFlatRateTariff / toOpenEndedFlatTariff", () => {
  /** A fixed-term product as the API actually returns it: one rate, valid
   * only from its launch date (not from time zero) with no end date. */
  function fixedTariff(pencePerKwh: number, standingPence: number, launchIso: string): TariffRates {
    const launchMs = Date.parse(launchIso);
    const iv: RateInterval = { validFromMs: launchMs, validToMs: Number.POSITIVE_INFINITY, pencePerUnitIncVat: pencePerKwh };
    return {
      productCode: "OE-FIX-TEST",
      tariffCode: "E-1R-OE-FIX-TEST-K",
      fuel: "electricity",
      displayName: "12M Fixed",
      unitRates: [iv],
      standingCharges: [{ ...iv, pencePerUnitIncVat: standingPence }],
    };
  }

  it("recognises a single-rate, single-standing-charge tariff as flat", () => {
    expect(isFlatRateTariff(fixedTariff(25, 50, "2026-07-18T00:00:00Z"))).toBe(true);
  });

  it("does not treat a multi-rate (TOU or history-of-changes) tariff as flat", () => {
    const tariff = fixedTariff(25, 50, "2026-07-18T00:00:00Z");
    tariff.unitRates = [...tariff.unitRates, { validFromMs: 0, validToMs: 1, pencePerUnitIncVat: 10 }];
    expect(isFlatRateTariff(tariff)).toBe(false);
  });

  it("prices readings from long before the tariff's launch date once widened — the whole point of the fast path", () => {
    // Real bug this guards: a fixed product launched July 2026 has only one
    // rate row (valid_from = launch), so a plain rateAt() against it leaves
    // every older reading unpriced — even though the published rate is a
    // flat quote that should apply to the whole comparison window.
    const tariff = fixedTariff(25, 50, "2026-07-18T00:00:00Z");
    const r = readings("2024-01-10T10:00:00Z", [2, 2]); // two years before launch
    const narrow = simulateTariff(r, tariff);
    expect(narrow.unpricedReadings).toBe(2); // confirms the bug exists without the fast path

    const widened = simulateTariff(r, toOpenEndedFlatTariff(tariff));
    expect(widened.unpricedReadings).toBe(0);
    expect(widened.unitCostPence).toBeCloseTo(2 * 25 + 2 * 25, 5);
    expect(widened.standingChargePence).toBeCloseTo(50, 5); // one day seen
  });
});
