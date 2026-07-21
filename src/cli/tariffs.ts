/**
 * Octopus retire and relaunch products (AGILE-22-08-31 → AGILE-23-12-06 →
 * AGILE-24-10-01, etc), so a multi-year backtest of "Agile" needs rates
 * stitched from several product codes. A TariffSpec names the chain; merge
 * order = priority (first product wins where histories overlap).
 */

import type { Fuel, RateInterval, TariffRates } from "../core/types.ts";
import { rateAt } from "../core/simulate.ts";

export interface TariffSpec {
  displayName: string;
  fuel: Fuel;
  /** Highest priority first (usually newest product). */
  productCodes: string[];
}

/** Merge rate histories; earlier entries in `chain` win on overlap. */
export function mergeTariffChain(chain: TariffRates[], displayName: string): TariffRates {
  const first = chain[0];
  if (!first) throw new Error(`Empty tariff chain for ${displayName}`);

  const mergeIntervals = (pick: (t: TariffRates) => RateInterval[]): RateInterval[] => {
    let accepted: RateInterval[] = [];
    for (const t of chain) {
      // A product's own intervals are already disjoint, so none of them can
      // cover another's midpoint — safe to check all of them against the
      // accepted set as it stood *before* this product, then sort once per
      // product rather than once per interval (O(n log n) vs O(n² log n)
      // for chains with tens of thousands of half-hourly rates).
      const toAdd: RateInterval[] = [];
      for (const iv of pick(t)) {
        // Accept only if the accepted set doesn't already cover this interval's midpoint.
        const mid =
          iv.validToMs === Number.POSITIVE_INFINITY
            ? iv.validFromMs + 1
            : (iv.validFromMs + iv.validToMs) / 2;
        if (rateAt(accepted, mid) === undefined) toAdd.push(iv);
      }
      accepted = accepted.concat(toAdd).sort((a, b) => a.validFromMs - b.validFromMs);
    }
    // Clip open-ended intervals against the start of the next one so a
    // lower-priority product's open interval can't shadow later history.
    accepted.sort((a, b) => a.validFromMs - b.validFromMs);
    for (let i = 0; i < accepted.length - 1; i++) {
      const cur = accepted[i]!;
      const next = accepted[i + 1]!;
      if (cur.validToMs > next.validFromMs) {
        accepted[i] = { ...cur, validToMs: next.validFromMs };
      }
    }
    return accepted;
  };

  return {
    productCode: chain.map((t) => t.productCode).join("+"),
    tariffCode: first.tariffCode,
    fuel: first.fuel,
    displayName,
    unitRates: mergeIntervals((t) => t.unitRates),
    standingCharges: mergeIntervals((t) => t.standingCharges),
  };
}

/** One agreement's rate history plus the window it actually applied. */
export interface AgreementRates {
  rates: TariffRates;
  /** Agreement validity, epoch ms UTC. Open-ended → POSITIVE_INFINITY. */
  fromMs: number;
  toMs: number;
}

function clipIntervals(intervals: RateInterval[], fromMs: number, toMs: number): RateInterval[] {
  const out: RateInterval[] = [];
  for (const iv of intervals) {
    const from = Math.max(iv.validFromMs, fromMs);
    const to = Math.min(iv.validToMs, toMs);
    if (from < to) out.push({ ...iv, validFromMs: from, validToMs: to });
  }
  return out;
}

/**
 * Stitch the rates of successive account agreements into one tariff, each
 * product's history clipped to the window that agreement was actually live.
 * Unlike mergeTariffChain (priority-based, for hypothetical backtests), this
 * is time-based: it reconstructs what you really paid.
 */
export function stitchAgreements(agreements: AgreementRates[], displayName: string): TariffRates {
  const first = agreements[0];
  if (!first) throw new Error(`No agreements to stitch for ${displayName}`);
  const stitch = (pick: (t: TariffRates) => RateInterval[]): RateInterval[] =>
    agreements
      .flatMap((a) => clipIntervals(pick(a.rates), a.fromMs, a.toMs))
      .sort((a, b) => a.validFromMs - b.validFromMs);
  return {
    productCode: agreements.map((a) => a.rates.productCode).join("+"),
    tariffCode: first.rates.tariffCode,
    fuel: first.rates.fuel,
    displayName,
    unitRates: stitch((t) => t.unitRates),
    standingCharges: stitch((t) => t.standingCharges),
  };
}

/**
 * Default comparison set. These chains cover roughly mid-2023 onwards; if you
 * extend PERIOD_FROM further back, add older product codes (see README).
 * Override via ELEC_TARIFFS / GAS_TARIFFS env vars without touching code.
 */
export const DEFAULT_ELEC_TARIFFS: TariffSpec[] = [
  {
    displayName: "Flexible (SVT)",
    fuel: "electricity",
    productCodes: ["VAR-22-11-01"],
  },
  {
    displayName: "Agile",
    fuel: "electricity",
    productCodes: ["AGILE-24-10-01", "AGILE-24-04-03", "AGILE-23-12-06", "AGILE-22-08-31"],
  },
  {
    displayName: "Tracker",
    fuel: "electricity",
    productCodes: ["SILVER-24-07-01", "SILVER-24-04-03", "SILVER-23-12-06", "SILVER-FLEX-22-11-25"],
  },
  {
    displayName: "12M Fixed",
    fuel: "electricity",
    productCodes: ["OE-FIX-12M-26-07-18"],
  },
  {
    displayName: "12M Fixed (Low SC)",
    fuel: "electricity",
    productCodes: ["OE-FIX-12M-LOWSC-26-07-18"],
  },
];

export const DEFAULT_GAS_TARIFFS: TariffSpec[] = [
  {
    displayName: "Flexible (SVT)",
    fuel: "gas",
    productCodes: ["VAR-22-11-01"],
  },
  {
    displayName: "Tracker",
    fuel: "gas",
    productCodes: ["SILVER-24-07-01", "SILVER-24-04-03", "SILVER-23-12-06", "SILVER-FLEX-22-11-25"],
  },
  {
    displayName: "12M Fixed",
    fuel: "gas",
    productCodes: ["OE-FIX-12M-26-07-18"],
  },
  {
    displayName: "12M Fixed (Low SC)",
    fuel: "gas",
    productCodes: ["OE-FIX-12M-LOWSC-26-07-18"],
  },
];

/**
 * Parse "Name:CODE1+CODE2,Name2:CODE3" into specs.
 */
export function parseTariffSpecs(raw: string, fuel: Fuel): TariffSpec[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const [name, codes] = entry.split(":");
      if (!name || !codes) throw new Error(`Bad tariff spec entry: "${entry}"`);
      return {
        displayName: name.trim(),
        fuel,
        productCodes: codes.split("+").map((c) => c.trim()),
      };
    });
}
