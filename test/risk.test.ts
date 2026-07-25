import { describe, expect, it } from "vitest";
import { riskStats, simulateTariff, standoutDays } from "../src/core/simulate.ts";
import type { ConsumptionReading, MonthlyCost, RateInterval, SimulationResult, TariffRates } from "../src/core/types.ts";

const HH = 30 * 60 * 1000;

function readings(startIso: string, kwhs: number[]): ConsumptionReading[] {
  const start = Date.parse(startIso);
  return kwhs.map((kwh, i) => ({
    startMs: start + i * HH,
    endMs: start + (i + 1) * HH,
    kwh,
  }));
}

function flatTariff(name: string, pencePerKwh: number, standingPence = 0): TariffRates {
  const open: RateInterval = {
    validFromMs: 0,
    validToMs: Number.POSITIVE_INFINITY,
    pencePerUnitIncVat: pencePerKwh,
  };
  return {
    productCode: name,
    tariffCode: `E-1R-${name}-K`,
    fuel: "electricity",
    displayName: name,
    unitRates: [open],
    standingCharges: [{ ...open, pencePerUnitIncVat: standingPence }],
  };
}

function monthly(entries: Record<string, number>): Map<string, MonthlyCost> {
  const m = new Map<string, MonthlyCost>();
  for (const [key, totalPence] of Object.entries(entries)) {
    m.set(key, { kwh: 0, unitCostPence: totalPence, standingChargePence: 0, totalPence, unpricedReadings: 0, totalReadings: 0 });
  }
  return m;
}

function fakeResult(tariff: TariffRates, monthEntries: Record<string, number>): SimulationResult {
  return {
    tariff,
    totalKwh: 0,
    unitCostPence: 0,
    standingChargePence: 0,
    totalPence: 0,
    effectivePencePerKwh: 0,
    unpricedReadings: 0,
    totalReadings: 0,
    monthly: monthly(monthEntries),
  };
}

describe("riskStats", () => {
  it("finds the worst month and the worst consecutive 3-month stretch", () => {
    const result = fakeResult(flatTariff("TEST", 20), {
      "2024-11": 1000,
      "2024-12": 1000,
      "2025-01": 5000, // spike
      "2025-02": 1000,
      "2025-03": 1000,
    });
    const stats = riskStats(result, [], result.tariff);
    expect(stats.worstMonthKey).toBe("2025-01");
    expect(stats.worstMonthPence).toBe(5000);
    // Dec+Jan+Feb (7000) beats Nov+Dec+Jan (7000 too, tie) or Jan+Feb+Mar (7000) —
    // all three windows containing the spike sum to 7000; assert the max is found.
    expect(stats.worstRolling3Pence).toBe(7000);
  });

  it("skips rolling-3 windows with a calendar gap", () => {
    const result = fakeResult(flatTariff("TEST", 20), {
      "2025-01": 100,
      "2025-02": 100,
      // gap: no March
      "2025-04": 9000,
      "2025-05": 100,
    });
    const stats = riskStats(result, [], result.tariff);
    // Only Jan-Feb-Mar or Feb-Mar-Apr etc would need March; the only valid
    // 3-consecutive-month window is none spanning the gap, so it falls back
    // to the worst single month.
    expect(stats.worstRolling3Key).toBe("2025-04");
    expect(stats.worstRolling3Pence).toBe(9000);
  });

  it("computes population std dev of a known small series", () => {
    const result = fakeResult(flatTariff("TEST", 20), {
      "2025-01": 1000,
      "2025-02": 5000,
      "2025-03": 1000,
    });
    const stats = riskStats(result, [], result.tariff);
    // mean = 2333.33, variance = ((1000-2333.33)^2*2 + (5000-2333.33)^2) / 3
    expect(stats.monthlyStdDevPence).toBeCloseTo(1885.62, 1);
  });

  it("reports zero std dev for a flat series", () => {
    const result = fakeResult(flatTariff("TEST", 20), {
      "2025-01": 1000,
      "2025-02": 1000,
      "2025-03": 1000,
    });
    const stats = riskStats(result, [], result.tariff);
    expect(stats.monthlyStdDevPence).toBe(0);
  });

  it("omits p99 and threshold kWh for flat (non-TOU) tariffs", () => {
    const result = fakeResult(flatTariff("TEST", 20), { "2025-01": 1000 });
    const stats = riskStats(result, [], result.tariff);
    expect(stats.p99HalfHourlyRatePence).toBeUndefined();
    expect(stats.kwhAboveThreshold).toBeUndefined();
  });

  it("computes p99 rate and kWh above threshold for time-of-use tariffs", () => {
    // 60 half-hourly intervals so unitRates.length > 50 (TOU threshold).
    const unitRates: RateInterval[] = [];
    for (let i = 0; i < 60; i++) {
      unitRates.push({
        validFromMs: i * HH,
        validToMs: (i + 1) * HH,
        pencePerUnitIncVat: i === 59 ? 100 : 10, // one expensive slot
      });
    }
    const tou: TariffRates = {
      productCode: "TOU",
      tariffCode: "E-1R-TOU-K",
      fuel: "electricity",
      displayName: "TOU",
      unitRates,
      standingCharges: [{ validFromMs: 0, validToMs: Number.POSITIVE_INFINITY, pencePerUnitIncVat: 0 }],
    };
    const rs = readings(new Date(0).toISOString(), new Array(60).fill(1));
    const result = fakeResult(tou, { "1970-01": 1000 });
    const stats = riskStats(result, rs, tou, 40);
    expect(stats.p99HalfHourlyRatePence).toBe(100);
    expect(stats.kwhAboveThreshold).toEqual({ thresholdPence: 40, kwh: 1 });
  });
});

describe("standoutDays", () => {
  it("finds the day the actual tariff diverged most from the best alternative", () => {
    // 3 days, 1 reading each (1 kWh). Day 2 has a spike on the actual tariff
    // (200p) but not on the alternative (flat 20p throughout).
    const dayMs = 24 * 60 * 60 * 1000;
    const rs: ConsumptionReading[] = [
      { startMs: Date.parse("2025-01-10T12:00:00Z"), endMs: 0, kwh: 1 },
      { startMs: Date.parse("2025-01-11T12:00:00Z"), endMs: 0, kwh: 1 },
      { startMs: Date.parse("2025-01-12T12:00:00Z"), endMs: 0, kwh: 1 },
    ];
    const day2Start = Date.parse("2025-01-11T00:00:00Z");
    const actualTariff: TariffRates = {
      productCode: "ACTUAL",
      tariffCode: "E-1R-ACTUAL-K",
      fuel: "electricity",
      displayName: "Actual",
      unitRates: [
        { validFromMs: 0, validToMs: day2Start, pencePerUnitIncVat: 20 },
        { validFromMs: day2Start, validToMs: day2Start + dayMs, pencePerUnitIncVat: 200 },
        { validFromMs: day2Start + dayMs, validToMs: Number.POSITIVE_INFINITY, pencePerUnitIncVat: 20 },
      ],
      standingCharges: [{ validFromMs: 0, validToMs: Number.POSITIVE_INFINITY, pencePerUnitIncVat: 0 }],
    };
    const altTariff = flatTariff("Agile", 20);

    const actualResult = simulateTariff(rs, actualTariff);
    const altResult = simulateTariff(rs, altTariff);

    const days = standoutDays(rs, actualResult, [altResult]);
    expect(days.biggestGapDay?.dateKey).toBe("2025-01-11");
    expect(days.biggestGapDay?.bestAlternative).toBe("Agile");
    expect(days.biggestGapDay?.gapPence).toBeCloseTo(180, 5);
    expect(days.dearestDay.dateKey).toBe("2025-01-11");
    expect(days.cheapestDay.pence).toBeCloseTo(20, 5);
  });

  it("never lets a tariff with a rate-history gap win as 'best alternative' via a false zero", () => {
    // Alternative has no rate data at all (e.g. a brand-new product whose
    // history doesn't cover this window) — it must never look "free".
    const rs: ConsumptionReading[] = [
      { startMs: Date.parse("2025-01-10T12:00:00Z"), endMs: 0, kwh: 1 },
      { startMs: Date.parse("2025-01-11T12:00:00Z"), endMs: 0, kwh: 1 },
    ];
    const actualTariff = flatTariff("Actual", 20);
    const noDataTariff: TariffRates = {
      productCode: "NEW",
      tariffCode: "E-1R-NEW-K",
      fuel: "electricity",
      displayName: "Brand New Fixed",
      unitRates: [], // no history at all
      standingCharges: [],
    };
    const actualResult = simulateTariff(rs, actualTariff);
    const altResult = simulateTariff(rs, noDataTariff);

    const days = standoutDays(rs, actualResult, [altResult]);
    expect(days.biggestGapDay).toBeUndefined();
  });

  it("finds the day usage most exceeded the household's own baseline", () => {
    const rs: ConsumptionReading[] = [
      { startMs: Date.parse("2025-01-10T12:00:00Z"), endMs: 0, kwh: 5 },
      { startMs: Date.parse("2025-01-11T12:00:00Z"), endMs: 0, kwh: 5 },
      { startMs: Date.parse("2025-01-12T12:00:00Z"), endMs: 0, kwh: 40 }, // spike usage
    ];
    const tariff = flatTariff("Flat", 20);
    const result = simulateTariff(rs, tariff);
    const days = standoutDays(rs, result, []);
    expect(days.biggestUsageDay.dateKey).toBe("2025-01-12");
    expect(days.biggestUsageDay.kwh).toBe(40);
    expect(days.biggestUsageDay.baselineKwh).toBe(5);
  });
});
