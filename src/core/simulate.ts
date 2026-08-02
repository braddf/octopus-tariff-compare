/**
 * The heart of the tool: price a stream of consumption readings against a
 * tariff's rate history. Pure functions, no I/O.
 */

import type {
  ConsumptionReading,
  MonthlyCost,
  RateInterval,
  SimulationResult,
  TariffRates,
  UsageProfile,
} from "./types.ts";
import { isOvernightHour, isPeakHour, londonBucket, londonDateKey } from "./time.ts";

/**
 * Binary search for the rate interval covering `epochMs`.
 * `intervals` must be sorted ascending by validFromMs and non-overlapping
 * (the Octopus API guarantees this per tariff).
 */
export function rateAt(intervals: RateInterval[], epochMs: number): RateInterval | undefined {
  let lo = 0;
  let hi = intervals.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const iv = intervals[mid]!;
    if (epochMs < iv.validFromMs) hi = mid - 1;
    else if (epochMs >= iv.validToMs) lo = mid + 1;
    else return iv;
  }
  return undefined;
}

/**
 * A tariff with exactly one published unit rate and one standing charge for
 * its whole (fetched) history — i.e. a fixed-term product, whose rate is
 * quoted once at launch and never varies with calendar month or time of day.
 * Month-matching / heating-tier fallback (asAtReprice) and window-replay
 * (stressReplay) exist to handle rates that *do* vary — applying them to a
 * fixed tariff instead makes it look like it has "no data" for 11 months of
 * the year, when the truth is simpler: the one published rate applies to
 * every reading, always.
 */
export function isFlatRateTariff(tariff: TariffRates): boolean {
  return tariff.unitRates.length === 1 && tariff.standingCharges.length === 1;
}

/**
 * Widen a flat-rate tariff's single unit rate and standing charge to cover
 * all time, so a plain rateAt() lookup (simulateTariff) prices every reading
 * regardless of date — the correct behaviour for a fixed product's published
 * rate, which isn't tied to when it happened to launch. Only meaningful when
 * isFlatRateTariff(tariff) is true.
 */
export function toOpenEndedFlatTariff(tariff: TariffRates): TariffRates {
  const unit = tariff.unitRates[0]!;
  const sc = tariff.standingCharges[0]!;
  return {
    ...tariff,
    unitRates: [{ validFromMs: -Infinity, validToMs: Infinity, pencePerUnitIncVat: unit.pencePerUnitIncVat }],
    standingCharges: [{ validFromMs: -Infinity, validToMs: Infinity, pencePerUnitIncVat: sc.pencePerUnitIncVat }],
  };
}

/** Cost a set of readings on one tariff. Readings need not be sorted. */
export function simulateTariff(
  readings: ConsumptionReading[],
  tariff: TariffRates,
): SimulationResult {
  let unitCostPence = 0;
  let totalKwh = 0;
  let unpriced = 0;
  const monthly = new Map<string, MonthlyCost>();
  const daysSeen = new Set<string>();

  const monthOf = (key: string): MonthlyCost => {
    let m = monthly.get(key);
    if (!m) {
      m = { kwh: 0, unitCostPence: 0, standingChargePence: 0, totalPence: 0, unpricedReadings: 0, totalReadings: 0 };
      monthly.set(key, m);
    }
    return m;
  };

  for (const r of readings) {
    const rate = rateAt(tariff.unitRates, r.startMs);
    const { yearMonth } = londonBucket(r.startMs);
    const m = monthOf(yearMonth);
    m.kwh += r.kwh;
    m.totalReadings += 1;
    totalKwh += r.kwh;
    daysSeen.add(londonDateKey(r.startMs));
    if (rate === undefined) {
      unpriced += 1;
      m.unpricedReadings += 1;
      continue;
    }
    const cost = r.kwh * rate.pencePerUnitIncVat;
    unitCostPence += cost;
    m.unitCostPence += cost;
  }

  // Standing charge: charged per local day with any consumption data.
  let standingChargePence = 0;
  for (const dayKey of daysSeen) {
    // Noon UTC on that day avoids DST edge cases for the lookup instant.
    const noonMs = Date.parse(`${dayKey}T12:00:00Z`);
    const sc = rateAt(tariff.standingCharges, noonMs);
    if (sc === undefined) continue;
    standingChargePence += sc.pencePerUnitIncVat;
    const { yearMonth } = londonBucket(noonMs);
    monthOf(yearMonth).standingChargePence += sc.pencePerUnitIncVat;
  }

  for (const m of monthly.values()) {
    m.totalPence = m.unitCostPence + m.standingChargePence;
  }

  const totalPence = unitCostPence + standingChargePence;
  return {
    tariff,
    totalKwh,
    unitCostPence,
    standingChargePence,
    totalPence,
    effectivePencePerKwh: totalKwh > 0 ? unitCostPence / totalKwh : 0,
    unpricedReadings: unpriced,
    totalReadings: readings.length,
    monthly,
  };
}

/** Profile stats that explain the comparison (peak share etc). */
export function usageProfile(readings: ConsumptionReading[]): UsageProfile {
  let totalKwh = 0;
  let peakKwh = 0;
  let overnightKwh = 0;
  const days = new Set<string>();
  for (const r of readings) {
    totalKwh += r.kwh;
    const { hour } = londonBucket(r.startMs);
    if (isPeakHour(hour)) peakKwh += r.kwh;
    if (isOvernightHour(hour)) overnightKwh += r.kwh;
    days.add(londonDateKey(r.startMs));
  }
  return {
    totalKwh,
    days: days.size,
    avgDailyKwh: days.size > 0 ? totalKwh / days.size : 0,
    peakShare: totalKwh > 0 ? peakKwh / totalKwh : 0,
    overnightShare: totalKwh > 0 ? overnightKwh / totalKwh : 0,
  };
}

/**
 * Load-shift sensitivity for time-of-use tariffs.
 *
 * Model: for each local day, take `shiftFraction` of the energy consumed in
 * the 16:00–19:00 window and move it into that day's cheapest half-hours
 * (spread evenly across the cheapest `targetSlots` slots). Deliberately
 * simple — it answers "does plausible shifting change the ranking?", not
 * "what is optimal dispatch".
 */
export function shiftPeakLoad(
  readings: ConsumptionReading[],
  tariff: TariffRates,
  shiftFraction: number,
  targetSlots = 8, // cheapest 4 hours
): ConsumptionReading[] {
  if (shiftFraction <= 0) return readings;

  const byDay = new Map<string, ConsumptionReading[]>();
  for (const r of readings) {
    const key = londonDateKey(r.startMs);
    const arr = byDay.get(key);
    if (arr) arr.push(r);
    else byDay.set(key, [r]);
  }

  const out: ConsumptionReading[] = [];
  for (const dayReadings of byDay.values()) {
    let shiftable = 0;
    const adjusted = dayReadings.map((r) => {
      const { hour } = londonBucket(r.startMs);
      if (isPeakHour(hour)) {
        const moved = r.kwh * shiftFraction;
        shiftable += moved;
        return { ...r, kwh: r.kwh - moved };
      }
      return { ...r };
    });

    if (shiftable > 0) {
      const priced = adjusted
        .map((r) => ({ r, rate: rateAt(tariff.unitRates, r.startMs) }))
        .filter((x): x is { r: ConsumptionReading; rate: RateInterval } => x.rate !== undefined)
        .sort((a, b) => a.rate.pencePerUnitIncVat - b.rate.pencePerUnitIncVat)
        .slice(0, targetSlots);
      if (priced.length > 0) {
        const perSlot = shiftable / priced.length;
        for (const { r } of priced) r.kwh += perSlot;
      } else {
        // Can't price this day; put the energy back where it came from.
        const peakSlots = adjusted.filter((r) => isPeakHour(londonBucket(r.startMs).hour));
        for (const r of peakSlots) r.kwh += shiftable / peakSlots.length;
      }
    }
    out.push(...adjusted);
  }
  return out;
}

// ---------------------------------------------------------------- risk stats

/** Tariffs with more unit-rate intervals than this are treated as time-of-use. */
const TOU_INTERVAL_THRESHOLD = 50;

export interface RiskStats {
  worstMonthKey: string;
  worstMonthPence: number;
  /** Worst rolling 3 consecutive calendar months (winter exposure). */
  worstRolling3Key: string; // "YYYY-MM..YYYY-MM"
  worstRolling3Pence: number;
  /** Population std dev of monthly total cost, pence. */
  monthlyStdDevPence: number;
  /** Time-of-use only; undefined for flat tariffs. */
  p99HalfHourlyRatePence?: number;
  /** kWh bought at a unit rate above the threshold. TOU only. */
  kwhAboveThreshold?: { thresholdPence: number; kwh: number };
}

function monthIndex(yearMonth: string): number {
  const [y, m] = yearMonth.split("-").map(Number);
  return y! * 12 + (m! - 1);
}

/**
 * Aggregate risk stats from a priced result — no modelling, just reporting
 * what the simulation already contains (worst month, worst winter stretch,
 * volatility, and time-of-use exposure to high rates).
 */
export function riskStats(
  result: SimulationResult,
  readings: ConsumptionReading[],
  tariff: TariffRates,
  highRateThresholdPence = 40,
  /**
   * Per-reading rate lookup. Defaults to a plain time-based rateAt() against
   * `tariff`, which is correct for a normally-priced result but wrong for a
   * stress-replay result — there, a reading's real date falls outside the
   * stress window's own date range, so every lookup would miss. Pass
   * `buildStressRateLookup(tariff, window)` (core/stress.ts) for those.
   */
  rateAtReading: (epochMs: number) => RateInterval | undefined = (ms) => rateAt(tariff.unitRates, ms),
): RiskStats {
  const months = [...result.monthly.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (months.length === 0) throw new Error("riskStats requires at least one priced month");

  let worstMonthKey = months[0]![0];
  let worstMonthPence = months[0]![1].totalPence;
  for (const [key, cost] of months) {
    if (cost.totalPence > worstMonthPence) {
      worstMonthKey = key;
      worstMonthPence = cost.totalPence;
    }
  }

  // Worst 3 *consecutive* calendar months — skip windows with a gap.
  let worstRolling3Key = worstMonthKey;
  let worstRolling3Pence = worstMonthPence;
  let sawConsecutiveWindow = false;
  for (let i = 0; i + 2 < months.length; i++) {
    const [k0, c0] = months[i]!;
    const [k1, c1] = months[i + 1]!;
    const [k2, c2] = months[i + 2]!;
    if (monthIndex(k1) - monthIndex(k0) !== 1 || monthIndex(k2) - monthIndex(k1) !== 1) continue;
    const sum = c0.totalPence + c1.totalPence + c2.totalPence;
    if (!sawConsecutiveWindow || sum > worstRolling3Pence) {
      worstRolling3Key = `${k0}..${k2}`;
      worstRolling3Pence = sum;
      sawConsecutiveWindow = true;
    }
  }

  const totals = months.map(([, c]) => c.totalPence);
  const mean = totals.reduce((a, b) => a + b, 0) / totals.length;
  const variance = totals.reduce((a, b) => a + (b - mean) ** 2, 0) / totals.length;
  const monthlyStdDevPence = Math.sqrt(variance);

  let p99HalfHourlyRatePence: number | undefined;
  let kwhAboveThreshold: { thresholdPence: number; kwh: number } | undefined;
  if (tariff.unitRates.length > TOU_INTERVAL_THRESHOLD) {
    const rates: number[] = [];
    let kwhAbove = 0;
    for (const r of readings) {
      const rate = rateAtReading(r.startMs);
      if (rate === undefined) continue;
      rates.push(rate.pencePerUnitIncVat);
      if (rate.pencePerUnitIncVat > highRateThresholdPence) kwhAbove += r.kwh;
    }
    kwhAboveThreshold = { thresholdPence: highRateThresholdPence, kwh: kwhAbove };
    if (rates.length > 0) {
      rates.sort((a, b) => a - b);
      const idx = Math.min(rates.length - 1, Math.ceil(0.99 * rates.length) - 1);
      p99HalfHourlyRatePence = rates[idx];
    }
  }

  return {
    worstMonthKey,
    worstMonthPence,
    worstRolling3Key,
    worstRolling3Pence,
    monthlyStdDevPence,
    p99HalfHourlyRatePence,
    kwhAboveThreshold,
  };
}

// ---------------------------------------------------------- coverage / no-fake-scaling

/** A full seasonal cycle needs every calendar month represented. */
const MONTHS_PER_YEAR = 12;

export interface CoverageAssessment {
  /** Distinct calendar months (Europe/London) with at least one priced reading. */
  monthsWithData: number;
  /** Of those, months where every reading was priced (no rate-history gap). */
  monthsFullyPriced: number;
  /**
   * True only when there's a genuine full seasonal cycle of real, fetched
   * data (12 distinct fully-priced calendar months) behind this result.
   *
   * NO-FAKE-SCALING RULE: annualisable is never derived by linear
   * extrapolation (e.g. "£40 over 9 days -> ×365/9"). A handful of summer
   * days scaled up that way would silently omit winter entirely and
   * understate cost worst for exactly the volatile tariffs this tool exists
   * to stress-test. If a tariff hasn't been priced across a real year, don't
   * scale it — refuse and say so; a gap is honest, a scaled guess isn't.
   */
  annualisable: boolean;
  /** Present iff !annualisable — why scaling to an annual figure was refused. */
  reason?: string;
}

export function assessCoverage(result: SimulationResult): CoverageAssessment {
  let monthsFullyPriced = 0;
  for (const m of result.monthly.values()) {
    if (m.totalReadings > 0 && m.unpricedReadings === 0) monthsFullyPriced += 1;
  }
  const monthsWithData = result.monthly.size;
  const annualisable = monthsFullyPriced >= MONTHS_PER_YEAR;
  return {
    monthsWithData,
    monthsFullyPriced,
    annualisable,
    reason: annualisable
      ? undefined
      : `only ${monthsFullyPriced} fully-priced calendar month(s) — too little history for an annual ` +
        `figure to mean anything; refusing to scale rather than guess`,
  };
}

// -------------------------------------------------------------- standout days

export interface StandoutDays {
  cheapestDay: { dateKey: string; pence: number };
  dearestDay: { dateKey: string; pence: number };
  /** Day your usage most exceeded your own daily baseline (median kWh). */
  biggestUsageDay: { dateKey: string; kwh: number; baselineKwh: number };
  /** THE narrative one: the single day where your actual tariff diverged
   *  most from the best available alternative that day. */
  biggestGapDay?: {
    dateKey: string;
    actualPence: number;
    bestAlternative: string;
    bestAlternativePence: number;
    gapPence: number;
  };
}

/**
 * Per-day total cost (unit cost + that day's standing charge) on one tariff.
 * A day with any unpriced reading (rate-history gap) is omitted entirely
 * rather than reported as a partial/zero cost — an understated number here
 * would let a tariff with no rate data win "cheapest"/"best alternative" by
 * accident, which is worse than just not comparing that day.
 */
function dailyCosts(readings: ConsumptionReading[], tariff: TariffRates): Map<string, number> {
  const kwhByDay = new Map<string, number>();
  const unitCostByDay = new Map<string, number>();
  const unpricedByDay = new Set<string>();
  for (const r of readings) {
    const day = londonDateKey(r.startMs);
    kwhByDay.set(day, (kwhByDay.get(day) ?? 0) + r.kwh);
    const rate = rateAt(tariff.unitRates, r.startMs);
    if (rate !== undefined) {
      unitCostByDay.set(day, (unitCostByDay.get(day) ?? 0) + r.kwh * rate.pencePerUnitIncVat);
    } else {
      unpricedByDay.add(day);
    }
  }
  const out = new Map<string, number>();
  for (const day of kwhByDay.keys()) {
    if (unpricedByDay.has(day)) continue;
    const noonMs = Date.parse(`${day}T12:00:00Z`); // avoids DST edge cases, as in simulateTariff
    const sc = rateAt(tariff.standingCharges, noonMs);
    if (sc === undefined) continue; // no standing-charge data either — same gap, same treatment
    out.set(day, (unitCostByDay.get(day) ?? 0) + sc.pencePerUnitIncVat);
  }
  return out;
}

/**
 * Named specific days for the retrospective narrative — the story a table
 * of aggregates can't tell (biggestGapDay is the emotional core: "on 12 Jan
 * you paid £X; on Agile it'd have been £Y").
 */
export function standoutDays(
  readings: ConsumptionReading[],
  actual: SimulationResult,
  alternatives: SimulationResult[],
): StandoutDays {
  const actualDaily = dailyCosts(readings, actual.tariff);
  if (actualDaily.size === 0) throw new Error("standoutDays requires at least one priced day");

  let cheapestDay = { dateKey: "", pence: Number.POSITIVE_INFINITY };
  let dearestDay = { dateKey: "", pence: Number.NEGATIVE_INFINITY };
  for (const [day, pence] of actualDaily) {
    if (pence < cheapestDay.pence) cheapestDay = { dateKey: day, pence };
    if (pence > dearestDay.pence) dearestDay = { dateKey: day, pence };
  }

  const kwhByDay = new Map<string, number>();
  for (const r of readings) {
    const day = londonDateKey(r.startMs);
    kwhByDay.set(day, (kwhByDay.get(day) ?? 0) + r.kwh);
  }
  const sortedKwh = [...kwhByDay.values()].sort((a, b) => a - b);
  const mid = Math.floor(sortedKwh.length / 2);
  const baselineKwh =
    sortedKwh.length % 2 === 0 ? (sortedKwh[mid - 1]! + sortedKwh[mid]!) / 2 : sortedKwh[mid]!;

  let biggestUsageDay = { dateKey: "", kwh: 0, baselineKwh };
  let bestExcess = Number.NEGATIVE_INFINITY;
  for (const [day, kwh] of kwhByDay) {
    const excess = kwh - baselineKwh;
    if (excess > bestExcess) {
      bestExcess = excess;
      biggestUsageDay = { dateKey: day, kwh, baselineKwh };
    }
  }

  let biggestGapDay: StandoutDays["biggestGapDay"];
  if (alternatives.length > 0) {
    const altDaily = alternatives.map((alt) => ({
      name: alt.tariff.displayName,
      daily: dailyCosts(readings, alt.tariff),
    }));
    let bestGap = Number.NEGATIVE_INFINITY;
    for (const [day, actualPence] of actualDaily) {
      let bestAltPence: number | undefined;
      let bestAltName = "";
      for (const alt of altDaily) {
        const p = alt.daily.get(day);
        if (p !== undefined && (bestAltPence === undefined || p < bestAltPence)) {
          bestAltPence = p;
          bestAltName = alt.name;
        }
      }
      if (bestAltPence === undefined) continue;
      const gap = actualPence - bestAltPence;
      if (gap > bestGap) {
        bestGap = gap;
        biggestGapDay = {
          dateKey: day,
          actualPence,
          bestAlternative: bestAltName,
          bestAlternativePence: bestAltPence,
          gapPence: gap,
        };
      }
    }
  }

  return { cheapestDay, dearestDay, biggestUsageDay, biggestGapDay };
}
