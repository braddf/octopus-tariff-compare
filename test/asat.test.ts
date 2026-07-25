import { describe, expect, it } from "vitest";
import { asAtReprice } from "../src/core/asat.ts";
import { londonHalfHourSlot } from "../src/core/time.ts";
import type { ConsumptionReading, RateInterval, TariffRates } from "../src/core/types.ts";

const HH = 30 * 60 * 1000;

function flatMonthTariff(monthRates: Array<{ fromIso: string; toIso: string; pence: number }>): TariffRates {
  const unitRates: RateInterval[] = monthRates
    .map((m) => ({
      validFromMs: Date.parse(m.fromIso),
      validToMs: Date.parse(m.toIso),
      pencePerUnitIncVat: m.pence,
    }))
    .sort((a, b) => a.validFromMs - b.validFromMs); // rateAt requires ascending order
  return {
    productCode: "ENV",
    tariffCode: "E-1R-ENV-K",
    fuel: "electricity",
    displayName: "Environment",
    unitRates,
    standingCharges: [],
  };
}

/** Builds a real-time-consistent TOU tariff: rate depends on LOCAL half-hour
 * slot (via the same Intl-based logic asAtReprice itself uses), so the
 * fixture is honest across a DST transition rather than dodging it. */
function localPatternTariff(fromIso: string, toIso: string, slotRate: (slot: number) => number): TariffRates {
  const from = Date.parse(fromIso);
  const to = Date.parse(toIso);
  const unitRates: RateInterval[] = [];
  for (let t = from; t < to; t += HH) {
    unitRates.push({ validFromMs: t, validToMs: t + HH, pencePerUnitIncVat: slotRate(londonHalfHourSlot(t)) });
  }
  return {
    productCode: "ENV-TOU",
    tariffCode: "E-1R-ENV-TOU-K",
    fuel: "electricity",
    displayName: "Environment TOU",
    unitRates,
    standingCharges: [],
  };
}

function reading(iso: string, kwh = 1): ConsumptionReading {
  return { startMs: Date.parse(iso), endMs: 0, kwh };
}

describe("asAtReprice", () => {
  it("prices a Feb reading on Feb rates, not Jul, when the environment has both", () => {
    const env = flatMonthTariff([
      { fromIso: "2026-02-01T00:00:00Z", toIso: "2026-03-01T00:00:00Z", pence: 10 },
      { fromIso: "2025-07-01T00:00:00Z", toIso: "2025-08-01T00:00:00Z", pence: 40 },
    ]);
    const result = asAtReprice(
      [reading("2024-02-10T12:00:00Z"), reading("2024-07-10T12:00:00Z")],
      env,
      { asAtMs: Date.parse("2026-08-01T00:00:00Z"), environmentMonths: 13 },
    );
    // Each reading priced individually to isolate which environment month it drew from.
    const feb = asAtReprice([reading("2024-02-10T12:00:00Z")], env, {
      asAtMs: Date.parse("2026-08-01T00:00:00Z"),
      environmentMonths: 13,
    });
    const jul = asAtReprice([reading("2024-07-10T12:00:00Z")], env, {
      asAtMs: Date.parse("2026-08-01T00:00:00Z"),
      environmentMonths: 13,
    });
    expect(feb.unitCostPence).toBeCloseTo(10, 5);
    expect(jul.unitCostPence).toBeCloseTo(40, 5);
    expect(result.unpricedReadings).toBe(0);
  });

  it("preserves Agile half-hourly shape within a matched month", () => {
    const env = localPatternTariff("2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z", (slot) =>
      slot === 0 ? 5 : slot === 10 ? 50 : 1,
    );
    const slot0 = asAtReprice([reading("2024-01-15T00:00:00Z")], env, {
      asAtMs: Date.parse("2026-02-01T00:00:00Z"),
      environmentMonths: 13,
    });
    const slot10 = asAtReprice([reading("2024-01-15T05:00:00Z")], env, {
      asAtMs: Date.parse("2026-02-01T00:00:00Z"),
      environmentMonths: 13,
    });
    expect(slot0.unitCostPence).toBeCloseTo(5, 5);
    expect(slot10.unitCostPence).toBeCloseTo(50, 5);
  });

  it("falls back to the nearest in-band month (Dec) when Feb is missing, with a quiet note", () => {
    const env = flatMonthTariff([
      { fromIso: "2025-11-01T00:00:00Z", toIso: "2025-12-01T00:00:00Z", pence: 5 }, // Nov — shoulder tier
      { fromIso: "2025-12-01T00:00:00Z", toIso: "2026-01-01T00:00:00Z", pence: 20 }, // Dec — deep-winter tier
    ]);
    const result = asAtReprice([reading("2024-02-10T12:00:00Z")], env, {
      asAtMs: Date.parse("2026-01-01T00:00:00Z"),
      environmentMonths: 2,
    });
    expect(result.unpricedReadings).toBe(0);
    expect(result.unitCostPence).toBeCloseTo(20, 5); // Dec, not Nov
    const note = result.monthNotes.get("2024-02");
    expect(note?.type).toBe("quiet-fallback");
    expect(note?.detail).toMatch(/December/);
    expect(note?.detail).toMatch(/cold-month/); // names the tier actually matched, not a generic "cold/warm"
  });

  it("refuses and leaves unpriced when only an out-of-band month is available (Apr for a Jan reading)", () => {
    const env = flatMonthTariff([{ fromIso: "2026-04-01T00:00:00Z", toIso: "2026-05-01T00:00:00Z", pence: 15 }]);
    const result = asAtReprice([reading("2024-01-10T12:00:00Z")], env, {
      asAtMs: Date.parse("2026-05-01T00:00:00Z"),
      environmentMonths: 1,
    });
    expect(result.unpricedReadings).toBe(1);
    expect(result.unitCostPence).toBe(0);
    const note = result.monthNotes.get("2024-01");
    expect(note?.type).toBe("refused");
    expect(note?.detail).toMatch(/insufficient seasonally-comparable/);
  });

  it("does not blend two different years' rates for the month nearest a mid-month as-at date (regression)", () => {
    // A day-preserving window (e.g. "12 months before the 25th") would split
    // July across two years and average them; the calendar-aligned window
    // must instead use only the one, most-recently-*completed* July.
    const env = flatMonthTariff([
      { fromIso: "2025-07-01T00:00:00Z", toIso: "2025-08-01T00:00:00Z", pence: 20 }, // last July
      { fromIso: "2026-07-01T00:00:00Z", toIso: "2026-08-01T00:00:00Z", pence: 999 }, // this (in-progress) July — must be excluded
    ]);
    const result = asAtReprice([reading("2024-07-10T12:00:00Z")], env, {
      asAtMs: Date.parse("2026-07-25T13:00:00Z"), // mid-month, not aligned to a month boundary
      environmentMonths: 12,
    });
    expect(result.unpricedReadings).toBe(0);
    expect(result.unitCostPence).toBeCloseTo(20, 5); // last July only, not a blend with 999p
  });

  it("mind DST: October's environment data (spanning the BST→GMT transition) still keys by true local half-hour", () => {
    // 2025-10-26 is the UK clocks-back day; this environment spans it, so the
    // sampling loop (fixed-size UTC ticks) crosses the offset change mid-month.
    const env = localPatternTariff("2025-10-01T00:00:00Z", "2025-11-01T00:00:00Z", (slot) => (slot === 36 ? 77 : 1));
    // Reading in a different October, at local 18:00 (slot 36) — before the
    // source month's own transition day in wall-clock terms either way.
    const before = asAtReprice([reading("2024-10-05T17:00:00Z")], env, {
      asAtMs: Date.parse("2025-11-01T00:00:00Z"),
      environmentMonths: 1,
    }); // 17:00 UTC = 18:00 BST
    const after = asAtReprice([reading("2024-10-29T18:00:00Z")], env, {
      asAtMs: Date.parse("2025-11-01T00:00:00Z"),
      environmentMonths: 1,
    }); // 18:00 UTC = 18:00 GMT
    expect(before.unitCostPence).toBeCloseTo(77, 5);
    expect(after.unitCostPence).toBeCloseTo(77, 5);
  });
});
