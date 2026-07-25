/**
 * As-at repricing — month-matched seasonal analog (SPEC-v0.2-risk.md §1).
 *
 * Prices historical consumption using the *current* rate environment instead
 * of whatever regime was in force when the consumption happened, so tariffs
 * can be compared "as offered now" without mixing price regimes. The core
 * rule: never cross seasons. Consumption shape is anchored to the calendar
 * month it actually happened in; only the rate environment varies. A reading
 * in February is always priced on February rates from the environment —
 * never on rates from whichever month the tool happens to be run in.
 *
 * Alignment reuses core/stress.ts's (calendar month, local half-hour slot)
 * table: a calendar-month-aligned 12-month environment window (see
 * environmentWindow) contains each calendar month exactly once, so the same
 * averaging machinery that handles a multi-year stress window degenerates
 * here to "the one real occurrence" — exactly the "most recent equivalent-
 * month rate data" this needs. (A day-aligned window would split the
 * boundary month across two years instead — see environmentWindow's doc.)
 *
 * Pure, no I/O — the CLI fetches the environment's rates (same tariffRates()
 * call as everywhere else) and hands them here.
 */

import type { ConsumptionReading, MonthlyCost, RateInterval, SimulationResult, TariffRates } from "./types.ts";
import {
  heatingRank,
  heatingTier,
  londonBucket,
  londonDateKey,
  londonHalfHourSlot,
  londonMonth,
  londonMonthStartUTC,
  type HeatingTier,
} from "./time.ts";
import { buildStandingChargeTable, buildUnitRateTable, slotKey, type StressWindow } from "./stress.ts";

export interface RepriceOptions {
  /** Reproducibility anchor. Defaults to Date.now(). */
  asAtMs?: number;
  /** How many full calendar months the environment window reaches back. Default 12 (a full year, ending the month before asAtMs's — see environmentWindow). */
  environmentMonths?: number;
}

export type MonthNoteType = "quiet-fallback" | "refused";

export interface MonthNote {
  type: MonthNoteType;
  detail: string;
}

export interface AsAtResult extends SimulationResult {
  /** Seasonal-fallback notes, keyed by the reading's own real "YYYY-MM". */
  monthNotes: Map<string, MonthNote>;
}

/** Human-readable name for the tier a fallback actually matched — the whole
 * point of the note is honesty about what it fell back to. */
function tierLabel(tier: HeatingTier): string {
  switch (tier) {
    case "deep-winter":
      return "cold-month";
    case "shoulder":
      return "shoulder-season";
    case "summer":
      return "warm-month";
  }
}

/**
 * The as-at environment window: `environmentMonths` whole Europe/London
 * calendar months ending the month before asAtMs's own month (exclusive of
 * asAtMs's month).
 *
 * Calendar-month-aligned deliberately, not a day-preserving subtraction: a
 * day-aligned window (e.g. "12 months before 25 July") splits the boundary
 * month across two different years and *averages* them — silently blending
 * two price regimes for exactly the month nearest the as-at date, which
 * defeats "most recent equivalent month" for that one month. Aligning to
 * whole months means every one of the 12 months appears exactly once, and
 * asAtMs's own still-in-progress month is excluded entirely rather than
 * diluted — its "most recent equivalent" naturally becomes last year's
 * completed occurrence instead.
 *
 * Boundaries use londonMonthStartUTC (true local midnight), not a plain UTC
 * month start: during BST a UTC month boundary is an hour late by local
 * time, which would otherwise leak a couple of half-hours from one side of
 * the boundary into the wrong month's bucket — the same class of bug at
 * smaller scale.
 */
export function environmentWindow(asAtMs: number, environmentMonths: number): { fromMs: number; toMs: number } {
  const { yearMonth } = londonBucket(asAtMs);
  const year = Number(yearMonth.slice(0, 4));
  const month0 = Number(yearMonth.slice(5, 7)) - 1; // 0-indexed
  const toMs = londonMonthStartUTC(year, month0);
  const fromMs = londonMonthStartUTC(year, month0 - environmentMonths);
  return { fromMs, toMs };
}

/**
 * Nearest available month by heating-rank distance, restricted to the same
 * heating tier as `month` (the "acceptable band" — see SPEC-v0.2-risk.md §1).
 * Returns undefined if no available month shares `month`'s tier.
 */
function nearestInBandMonth(month: number, availableMonths: Set<number>): number | undefined {
  const tier = heatingTier(month);
  let best: number | undefined;
  let bestDist = Infinity;
  for (const candidate of availableMonths) {
    if (heatingTier(candidate) !== tier) continue;
    const dist = Math.abs(heatingRank(candidate) - heatingRank(month));
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return best;
}

/**
 * Per-reading rate lookup matching asAtReprice's own month-match + heating-
 * tier fallback — for anything that needs to price a reading against the
 * as-at environment the same way asAtReprice does, without re-running the
 * full reprice (e.g. riskStats' p99/threshold pass, which would otherwise
 * miss every reading the same way it originally did for stress results: a
 * plain time-based rateAt() against tariffAsAtRates can't work, because the
 * reading's real date falls outside the environment window's own range).
 */
export function buildAsAtRateLookup(
  tariffAsAtRates: TariffRates,
  opts: RepriceOptions = {},
): (epochMs: number) => RateInterval | undefined {
  const asAtMs = opts.asAtMs ?? Date.now();
  const environmentMonths = opts.environmentMonths ?? 12;
  const window: StressWindow = { label: "as-at environment", ...environmentWindow(asAtMs, environmentMonths) };
  const unitRateTable = buildUnitRateTable(tariffAsAtRates, window);
  const availableUnitMonths = new Set([...unitRateTable.keys()].map((k) => Number(k.split("-")[0])));

  return (epochMs: number) => {
    const month = londonMonth(epochMs);
    const slot = londonHalfHourSlot(epochMs);
    let pence = unitRateTable.get(slotKey(month, slot));
    if (pence === undefined && !availableUnitMonths.has(month)) {
      const fallbackMonth = nearestInBandMonth(month, availableUnitMonths);
      if (fallbackMonth !== undefined) pence = unitRateTable.get(slotKey(fallbackMonth, slot));
    }
    return pence === undefined
      ? undefined
      : { validFromMs: 0, validToMs: Number.POSITIVE_INFINITY, pencePerUnitIncVat: pence };
  };
}

/**
 * Re-price `readings` on `tariffAsAtRates`' most recent equivalent-month
 * rates. Each reading is priced on real data from the same calendar month;
 * when the environment has no data for that month (new tariff, short
 * history), falls back to the nearest month within the same heating tier
 * (quiet note) or refuses and leaves the reading unpriced if even that isn't
 * available (out-of-band — see SPEC-v0.2-risk.md §1 for the rationale).
 */
export function asAtReprice(
  readings: ConsumptionReading[],
  tariffAsAtRates: TariffRates,
  opts: RepriceOptions = {},
): AsAtResult {
  const asAtMs = opts.asAtMs ?? Date.now();
  const environmentMonths = opts.environmentMonths ?? 12;
  const window: StressWindow = { label: "as-at environment", ...environmentWindow(asAtMs, environmentMonths) };

  const unitRateTable = buildUnitRateTable(tariffAsAtRates, window);
  const standingChargeTable = buildStandingChargeTable(tariffAsAtRates, window);
  const availableUnitMonths = new Set([...unitRateTable.keys()].map((k) => Number(k.split("-")[0])));
  const availableScMonths = new Set(standingChargeTable.keys());

  const monthNotes = new Map<string, MonthNote>();
  // Cache the fallback decision per calendar month (1-12) — it doesn't vary
  // per reading, only whether that month's own data is missing.
  const unitFallbackFor = new Map<number, number | undefined>();
  const resolveUnitFallback = (month: number): number | undefined => {
    if (!unitFallbackFor.has(month)) unitFallbackFor.set(month, nearestInBandMonth(month, availableUnitMonths));
    return unitFallbackFor.get(month);
  };
  const scFallbackFor = new Map<number, number | undefined>();
  const resolveScFallback = (month: number): number | undefined => {
    if (!scFallbackFor.has(month)) scFallbackFor.set(month, nearestInBandMonth(month, availableScMonths));
    return scFallbackFor.get(month);
  };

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

  const noteMonthName = (m: number): string =>
    new Date(Date.UTC(2000, m - 1, 1)).toLocaleString("en-GB", { month: "long" });

  for (const r of readings) {
    const { yearMonth } = londonBucket(r.startMs);
    const m = monthOf(yearMonth);
    m.kwh += r.kwh;
    m.totalReadings += 1;
    totalKwh += r.kwh;
    daysSeen.add(londonDateKey(r.startMs));

    const month = londonMonth(r.startMs);
    const slot = londonHalfHourSlot(r.startMs);

    let rate = unitRateTable.get(slotKey(month, slot));
    if (rate === undefined && !availableUnitMonths.has(month)) {
      const fallbackMonth = resolveUnitFallback(month);
      if (fallbackMonth !== undefined) {
        rate = unitRateTable.get(slotKey(fallbackMonth, slot));
        if (rate !== undefined && !monthNotes.has(yearMonth)) {
          monthNotes.set(yearMonth, {
            type: "quiet-fallback",
            detail: `${noteMonthName(month)} priced on ${noteMonthName(fallbackMonth)} rates — nearest ${tierLabel(heatingTier(fallbackMonth))} data for this product`,
          });
        }
      } else if (!monthNotes.has(yearMonth)) {
        monthNotes.set(yearMonth, {
          type: "refused",
          detail: `insufficient seasonally-comparable rate data for ${noteMonthName(month)}`,
        });
      }
    }

    if (rate === undefined) {
      unpriced += 1;
      m.unpricedReadings += 1;
      continue;
    }
    const cost = r.kwh * rate;
    unitCostPence += cost;
    m.unitCostPence += cost;
  }

  let standingChargePence = 0;
  for (const dayKey of daysSeen) {
    const noonMs = Date.parse(`${dayKey}T12:00:00Z`);
    const month = londonMonth(noonMs);
    let sc = standingChargeTable.get(month);
    if (sc === undefined) {
      const fallbackMonth = resolveScFallback(month);
      if (fallbackMonth !== undefined) sc = standingChargeTable.get(fallbackMonth);
    }
    if (sc === undefined) continue;
    standingChargePence += sc;
    const { yearMonth } = londonBucket(noonMs);
    monthOf(yearMonth).standingChargePence += sc;
  }

  for (const m of monthly.values()) m.totalPence = m.unitCostPence + m.standingChargePence;

  const totalPence = unitCostPence + standingChargePence;
  return {
    tariff: tariffAsAtRates,
    totalKwh,
    unitCostPence,
    standingChargePence,
    totalPence,
    effectivePencePerKwh: totalKwh > 0 ? unitCostPence / totalKwh : 0,
    unpricedReadings: unpriced,
    totalReadings: readings.length,
    monthly,
    monthNotes,
  };
}
