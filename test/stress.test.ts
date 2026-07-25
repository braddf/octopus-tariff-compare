import { describe, expect, it } from "vitest";
import { buildStressRateLookup, stressReplay, type StressWindow } from "../src/core/stress.ts";
import { riskStats, simulateTariff } from "../src/core/simulate.ts";
import type { ConsumptionReading, RateInterval, TariffRates } from "../src/core/types.ts";

const HH = 30 * 60 * 1000;

/**
 * Builds a TariffRates whose unit rate for each half-hour is `slotRate(slot)`
 * where slot = 0..47 (local half-hour-of-day). Dates are chosen in January
 * (GMT, no BST) so UTC half-hour index === local half-hour slot, keeping the
 * fixtures easy to reason about.
 */
function dailyPatternTariff(
  name: string,
  startIso: string,
  days: number,
  slotRate: (slot: number) => number,
  standingPence = 0,
): TariffRates {
  const start = Date.parse(startIso);
  const unitRates: RateInterval[] = [];
  for (let i = 0; i < days * 48; i++) {
    const from = start + i * HH;
    unitRates.push({ validFromMs: from, validToMs: from + HH, pencePerUnitIncVat: slotRate(i % 48) });
  }
  return {
    productCode: name,
    tariffCode: `E-1R-${name}-K`,
    fuel: "electricity",
    displayName: name,
    unitRates,
    standingCharges: [
      { validFromMs: start, validToMs: start + days * 24 * 60 * 60 * 1000, pencePerUnitIncVat: standingPence },
    ],
  };
}

function readingsForPattern(startIso: string, days: number, kwh: (slot: number) => number): ConsumptionReading[] {
  const start = Date.parse(startIso);
  const out: ConsumptionReading[] = [];
  for (let i = 0; i < days * 48; i++) {
    const from = start + i * HH;
    out.push({ startMs: from, endMs: from + HH, kwh: kwh(i % 48) });
  }
  return out;
}

describe("stressReplay", () => {
  it("prices a reading by (month, half-hour slot), not by absolute date", () => {
    // Stress window: 2 days in Jan 2026, slot 0 = 5p, slot 10 = 50p, else 1p.
    const stressWindow: StressWindow = { label: "test", fromMs: Date.parse("2026-01-01T00:00:00Z"), toMs: Date.parse("2026-01-03T00:00:00Z") };
    const stressTariff = dailyPatternTariff("STRESS", "2026-01-01T00:00:00Z", 2, (slot) =>
      slot === 0 ? 5 : slot === 10 ? 50 : 1,
    );

    // Readings in a *different* January (2024) — same month, different year/date.
    const readings: ConsumptionReading[] = [
      { startMs: Date.parse("2024-01-15T00:00:00Z"), endMs: 0, kwh: 1 }, // slot 0
      { startMs: Date.parse("2024-01-15T05:00:00Z"), endMs: 0, kwh: 1 }, // slot 10
    ];

    const result = stressReplay(readings, stressTariff, stressWindow);
    expect(result.unpricedReadings).toBe(0);
    expect(result.unitCostPence).toBeCloseTo(5 + 50, 5);
  });

  it("pairs each reading with its own calendar month, not an adjacent one (Dec vs Jan)", () => {
    // Stress window spans two different real calendar months (Dec + Jan),
    // each with a distinct, unmistakable flat rate — a Dec<->Jan swap or
    // off-by-one would show up as the wrong price for at least one reading.
    const decStart = Date.parse("2022-12-15T00:00:00Z");
    const janStart = Date.parse("2023-01-15T00:00:00Z");
    const stressTariff: TariffRates = {
      productCode: "CRISIS",
      tariffCode: "E-1R-CRISIS-K",
      fuel: "electricity",
      displayName: "Crisis",
      unitRates: [
        { validFromMs: decStart, validToMs: decStart + 2 * 24 * 60 * 60 * 1000, pencePerUnitIncVat: 111 },
        { validFromMs: janStart, validToMs: janStart + 2 * 24 * 60 * 60 * 1000, pencePerUnitIncVat: 222 },
      ],
      standingCharges: [],
    };
    const stressWindow: StressWindow = {
      label: "test",
      fromMs: Date.parse("2022-12-01T00:00:00Z"),
      toMs: Date.parse("2023-02-01T00:00:00Z"),
    };

    // Real consumption dated in a *different* year's Dec and Jan.
    const decReading: ConsumptionReading = { startMs: Date.parse("2025-12-10T00:00:00Z"), endMs: 0, kwh: 1 };
    const janReading: ConsumptionReading = { startMs: Date.parse("2026-01-10T00:00:00Z"), endMs: 0, kwh: 1 };

    const decResult = stressReplay([decReading], stressTariff, stressWindow);
    const janResult = stressReplay([janReading], stressTariff, stressWindow);

    expect(decResult.unitCostPence).toBeCloseTo(111, 5);
    expect(janResult.unitCostPence).toBeCloseTo(222, 5);
  });

  it("leaves readings unpriced when their month isn't covered by the window", () => {
    const stressWindow: StressWindow = { label: "test", fromMs: Date.parse("2026-01-01T00:00:00Z"), toMs: Date.parse("2026-01-03T00:00:00Z") };
    const stressTariff = dailyPatternTariff("STRESS", "2026-01-01T00:00:00Z", 2, () => 10);

    const readings: ConsumptionReading[] = [
      { startMs: Date.parse("2024-01-10T00:00:00Z"), endMs: 0, kwh: 1 }, // January — covered
      { startMs: Date.parse("2024-06-10T00:00:00Z"), endMs: 0, kwh: 1 }, // June — not covered
    ];

    const result = stressReplay(readings, stressTariff, stressWindow);
    expect(result.unpricedReadings).toBe(1);
    expect(result.unitCostPence).toBeCloseTo(10, 5);
  });

  it("averages the standing charge across days sharing a covered month", () => {
    const stressWindow: StressWindow = { label: "test", fromMs: Date.parse("2026-01-01T00:00:00Z"), toMs: Date.parse("2026-01-03T00:00:00Z") };
    const stressTariff: TariffRates = {
      productCode: "STRESS",
      tariffCode: "E-1R-STRESS-K",
      fuel: "electricity",
      displayName: "Stress",
      unitRates: [{ validFromMs: 0, validToMs: Number.POSITIVE_INFINITY, pencePerUnitIncVat: 0 }],
      standingCharges: [
        { validFromMs: Date.parse("2026-01-01T00:00:00Z"), validToMs: Date.parse("2026-01-02T00:00:00Z"), pencePerUnitIncVat: 20 },
        { validFromMs: Date.parse("2026-01-02T00:00:00Z"), validToMs: Date.parse("2026-01-03T00:00:00Z"), pencePerUnitIncVat: 30 },
      ],
    };
    const readings: ConsumptionReading[] = [{ startMs: Date.parse("2024-01-05T12:00:00Z"), endMs: 0, kwh: 1 }];

    const result = stressReplay(readings, stressTariff, stressWindow);
    expect(result.standingChargePence).toBeCloseTo(25, 5); // average of 20 and 30
  });

  it("hits a TOU tariff harder than a flat one for the same peak-weighted consumption and uniform-vs-shaped stress", () => {
    const days = 3;
    // Peak-weighted profile: slot 36 (18:00) carries most of the volume.
    const readings = readingsForPattern("2024-01-08T00:00:00Z", days, (slot) => (slot === 36 ? 5 : 0.1));

    const flatCentral = dailyPatternTariff("FLAT-CENTRAL", "2024-01-08T00:00:00Z", days, () => 20);
    const touCentral = dailyPatternTariff("TOU-CENTRAL", "2024-01-08T00:00:00Z", days, (slot) => (slot === 36 ? 30 : 10));

    const stressWindow: StressWindow = { label: "stress", fromMs: Date.parse("2026-01-01T00:00:00Z"), toMs: Date.parse("2026-01-04T00:00:00Z") };
    // Flat tariff: uniform 5x jump. TOU tariff: peak blows out 10x, off-peak barely moves (1.2x) —
    // the real-world "evening peaks blow out more than overnight troughs" shape change.
    const flatStress = dailyPatternTariff("FLAT-STRESS", "2026-01-01T00:00:00Z", 3, () => 100);
    const touStress = dailyPatternTariff("TOU-STRESS", "2026-01-01T00:00:00Z", 3, (slot) => (slot === 36 ? 300 : 12));

    const flatCentralResult = simulateTariff(readings, flatCentral);
    const flatStressResult = stressReplay(readings, flatStress, stressWindow);
    const touCentralResult = simulateTariff(readings, touCentral);
    const touStressResult = stressReplay(readings, touStress, stressWindow);

    expect(flatStressResult.totalPence).toBeGreaterThan(flatCentralResult.totalPence);
    expect(touStressResult.totalPence).toBeGreaterThan(touCentralResult.totalPence);

    const flatRatio = flatStressResult.totalPence / flatCentralResult.totalPence;
    const touRatio = touStressResult.totalPence / touCentralResult.totalPence;
    expect(touRatio).toBeGreaterThan(flatRatio);
  });

  it("buildStressRateLookup lets riskStats' p99 pass see stress rates (regression: was always blank)", () => {
    // riskStats' TOU pass used to call rateAt(tariff.unitRates, reading.startMs)
    // directly — for a stress tariff, whose intervals only exist within the
    // stress window's own date range, every real-dated reading missed, so
    // p99HalfHourlyRatePence was always undefined for stress results.
    const days = 3;
    const readings = readingsForPattern("2024-01-08T00:00:00Z", days, () => 1);
    const touStress = dailyPatternTariff("TOU-STRESS", "2026-01-01T00:00:00Z", days, (slot) =>
      slot === 36 ? 300 : 12,
    );
    const stressWindow: StressWindow = {
      label: "stress",
      fromMs: Date.parse("2026-01-01T00:00:00Z"),
      toMs: Date.parse("2026-01-04T00:00:00Z"),
    };

    const stressResult = stressReplay(readings, touStress, stressWindow);
    const rateAtReading = buildStressRateLookup(touStress, stressWindow);
    const stats = riskStats(stressResult, readings, touStress, 40, rateAtReading);

    expect(stats.p99HalfHourlyRatePence).toBeDefined();
    expect(stats.p99HalfHourlyRatePence).toBeCloseTo(300, 5);
  });
});
