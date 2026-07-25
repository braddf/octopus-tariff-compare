/**
 * Empirical stress replay: re-price historical consumption using rates drawn
 * from a different, known-bad historical rate window — not a uniform "+40%"
 * multiplier. Real stress events change rate *shape* (evening peaks blow out
 * more than overnight troughs), so a multiplier understates how much worse
 * time-of-use tariffs get hit; replaying real rates captures that for free,
 * and reproduces the price cap's quarterly lag without hand-coded assumptions.
 *
 * Pure, no I/O — the CLI fetches the stress window's rates the same way it
 * fetches any other tariff's, then hands them here.
 */

import type { ConsumptionReading, MonthlyCost, RateInterval, SimulationResult, TariffRates } from "./types.ts";
import { rateAt } from "./simulate.ts";
import { londonBucket, londonDateKey, londonHalfHourSlot, londonMonth } from "./time.ts";

export interface StressWindow {
  label: string; // e.g. "Conflict spike Mar–Jun 2026"
  fromMs: number;
  toMs: number;
}

const HALF_HOUR_MS = 30 * 60 * 1000;

export function slotKey(month: number, slot: number): string {
  return `${month}-${slot}`;
}

/**
 * Average unit rate per (calendar month, local half-hour slot), across every
 * occurrence of that slot within the window. Averaging (rather than picking
 * one occurrence) is what makes multi-day/multi-year windows behave sensibly
 * without a separate tiling step: every "January, 18:00" half-hour in the
 * window contributes to one smoothed "January 18:00" stress rate.
 *
 * Exported for reuse by core/asat.ts: a 12-13 month "as-at" window contains
 * each calendar month at most once, so the same averaging degenerates to
 * "the one real occurrence" — the "most recent equivalent-month" card §1
 * needs, with no separate implementation required.
 */
export function buildUnitRateTable(tariff: TariffRates, window: StressWindow): Map<string, number> {
  const sums = new Map<string, { total: number; count: number }>();
  for (let t = window.fromMs; t < window.toMs; t += HALF_HOUR_MS) {
    const rate = rateAt(tariff.unitRates, t);
    if (rate === undefined) continue;
    const key = slotKey(londonMonth(t), londonHalfHourSlot(t));
    const entry = sums.get(key);
    if (entry) {
      entry.total += rate.pencePerUnitIncVat;
      entry.count += 1;
    } else {
      sums.set(key, { total: rate.pencePerUnitIncVat, count: 1 });
    }
  }
  const out = new Map<string, number>();
  for (const [key, { total, count }] of sums) out.set(key, total / count);
  return out;
}

/** Average standing charge per calendar month, across every local day in the window. */
export function buildStandingChargeTable(tariff: TariffRates, window: StressWindow): Map<number, number> {
  const sums = new Map<number, { total: number; count: number }>();
  const seenDays = new Set<string>();
  for (let t = window.fromMs; t < window.toMs; t += HALF_HOUR_MS) {
    const day = londonDateKey(t);
    if (seenDays.has(day)) continue;
    seenDays.add(day);
    const noonMs = Date.parse(`${day}T12:00:00Z`); // avoids DST edge cases, as elsewhere
    const sc = rateAt(tariff.standingCharges, noonMs);
    if (sc === undefined) continue;
    const month = londonMonth(noonMs);
    const entry = sums.get(month);
    if (entry) {
      entry.total += sc.pencePerUnitIncVat;
      entry.count += 1;
    } else {
      sums.set(month, { total: sc.pencePerUnitIncVat, count: 1 });
    }
  }
  const out = new Map<number, number>();
  for (const [month, { total, count }] of sums) out.set(month, total / count);
  return out;
}

/**
 * Per-reading rate lookup matching stressReplay's own (month, half-hour-slot)
 * alignment — for anything that needs to price a reading against the stress
 * window the same way stressReplay does, without re-pricing everything
 * (e.g. riskStats' p99/threshold pass, which needs a rate per reading but
 * can't use a plain time-based rateAt() against tariffStressRates, since the
 * reading's real date falls outside the stress window's own date range).
 */
export function buildStressRateLookup(
  tariffStressRates: TariffRates,
  window: StressWindow,
): (epochMs: number) => RateInterval | undefined {
  const table = buildUnitRateTable(tariffStressRates, window);
  return (epochMs: number) => {
    const pence = table.get(slotKey(londonMonth(epochMs), londonHalfHourSlot(epochMs)));
    return pence === undefined
      ? undefined
      : { validFromMs: 0, validToMs: Number.POSITIVE_INFINITY, pencePerUnitIncVat: pence };
  };
}

/**
 * Re-price `readings` using rates drawn from `window` of `tariffStressRates`'
 * history. Alignment is by (calendar month, local half-hour-of-day) — "what
 * would a cold February evening cost at conflict-peak prices" — not by
 * absolute date, so the window's rates apply regardless of which year the
 * consumption or the stress event happened in.
 *
 * A reading whose (month, slot) has no data anywhere in the window — because
 * the window doesn't span that calendar month — is left unpriced, same
 * convention as everywhere else in this codebase (`unpricedReadings`, an
 * understated total rather than a silently-wrong one). Coverage reporting
 * ("stress applied to N of 12 months") is a CLI concern once §1's as-at
 * pairing exists to report it against.
 */
export function stressReplay(
  readings: ConsumptionReading[],
  tariffStressRates: TariffRates,
  window: StressWindow,
): SimulationResult {
  const unitRateTable = buildUnitRateTable(tariffStressRates, window);
  const standingChargeTable = buildStandingChargeTable(tariffStressRates, window);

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
    const { yearMonth } = londonBucket(r.startMs);
    const m = monthOf(yearMonth);
    m.kwh += r.kwh;
    m.totalReadings += 1;
    totalKwh += r.kwh;
    daysSeen.add(londonDateKey(r.startMs));

    const rate = unitRateTable.get(slotKey(londonMonth(r.startMs), londonHalfHourSlot(r.startMs)));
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
    const sc = standingChargeTable.get(londonMonth(noonMs));
    if (sc === undefined) continue;
    standingChargePence += sc;
    const { yearMonth } = londonBucket(noonMs);
    monthOf(yearMonth).standingChargePence += sc;
  }

  for (const m of monthly.values()) m.totalPence = m.unitCostPence + m.standingChargePence;

  const totalPence = unitCostPence + standingChargePence;
  return {
    tariff: tariffStressRates,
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
