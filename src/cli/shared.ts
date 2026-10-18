/**
 * Helpers shared between the single-site CLI (index.ts) and the multi-site
 * account-driven runner (sites.ts): .env loading, formatting, the comparison
 * and monthly tables, and the tariff-fetch plumbing (actual-agreement
 * stitching, chain fetches, as-at builds). Node-only — imports the client.
 */

import { existsSync, readFileSync } from "node:fs";
import {
  assessCoverage,
  simulateTariff,
} from "../core/simulate.ts";
import { asAtReprice, environmentWindow, type AsAtResult } from "../core/asat.ts";
import type { ConsumptionReading, Fuel, SimulationResult, TariffRates } from "../core/types.ts";
import { OctopusClient, parseTariffCode, type AccountAgreement } from "./octopus.ts";
import { mergeTariffChain, stitchAgreements, type AgreementRates, type TariffSpec } from "./tariffs.ts";

// ------------------------------------------------------------------ env

export function loadDotEnv(path = ".env"): void {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!(key in process.env)) process.env[key] = value;
  }
}

export function required(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing required env var ${name} — see .env.example`);
    process.exit(1);
  }
  return v;
}

// ------------------------------------------------------------------ format

export const gbp = (pence: number): string =>
  `£${(pence / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;

export function pad(s: string, width: number): string {
  return s.length >= width ? s : s + " ".repeat(width - s.length);
}
export function padLeft(s: string, width: number): string {
  return s.length >= width ? s : " ".repeat(width - s.length) + s;
}

/** Below this fraction of readings priced, a headline total is more gap than signal. */
export const MIN_COVERAGE_FOR_TOTAL = 0.95;

export function coverage(r: SimulationResult): number {
  return r.totalReadings > 0 ? 1 - r.unpricedReadings / r.totalReadings : 1;
}

export function printComparisonTable(results: SimulationResult[], baselineIdx = 0): void {
  const base = results[baselineIdx];
  const header = ["Tariff", "Total", "Unit cost", "Standing", "p/kWh", "Coverage", "vs baseline"];
  const rows = results.map((r) => {
    const cov = coverage(r);
    // Either signal disqualifies the headline total: a raw rate-history gap
    // (coverage fraction) or too little seasonal spread to be annualisable
    // (see assessCoverage's no-fake-scaling rule) — a tariff can fail the
    // latter with a perfectly gap-free but short history.
    const lowCoverage = cov < MIN_COVERAGE_FOR_TOTAL || !assessCoverage(r).annualisable;
    let vsBaseline: string;
    if (r === base) {
      vsBaseline = "—";
    } else if (!base || r.unpricedReadings > 0 || base.unpricedReadings > 0) {
      // A gap in either side's rate history understates its total, so any
      // delta computed from it is meaningless (or worse, flatters the gappy
      // tariff) — refuse rather than print a misleading number.
      vsBaseline = "insufficient history";
    } else {
      vsBaseline = `${r.totalPence <= base.totalPence ? "−" : "+"}${gbp(Math.abs(r.totalPence - base.totalPence))}`;
    }
    return [
      r.tariff.displayName,
      lowCoverage ? "low coverage" : gbp(r.totalPence),
      lowCoverage ? "—" : gbp(r.unitCostPence),
      lowCoverage ? "—" : gbp(r.standingChargePence),
      lowCoverage ? "—" : r.effectivePencePerKwh.toFixed(2),
      pct(cov),
      vsBaseline,
    ];
  });
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i]!.length)));
  console.log(header.map((h, i) => pad(h, widths[i]!)).join("  "));
  console.log(widths.map((w) => "─".repeat(w)).join("  "));
  for (const row of rows) {
    console.log(row.map((cell, i) => (i === 0 ? pad(cell, widths[i]!) : padLeft(cell, widths[i]!))).join("  "));
  }
  for (const r of results) {
    if (r.unpricedReadings > 0) {
      console.log(
        `⚠  ${r.tariff.displayName}: ${r.unpricedReadings} readings had no rate data ` +
          `(product chain gap — its total is understated; see README)`,
      );
      continue; // already explains the gap; avoid a second, redundant warning below
    }
    const covAssessment = assessCoverage(r);
    if (!covAssessment.annualisable) {
      console.log(`⚠  ${r.tariff.displayName}: ${covAssessment.reason}`);
    }
  }
}

export function printMonthlyTable(results: SimulationResult[]): void {
  const months = [...new Set(results.flatMap((r) => [...r.monthly.keys()]))].sort();
  const header = ["Month", ...results.map((r) => r.tariff.displayName)];
  const rows = months.map((m) => [
    m,
    ...results.map((r) => {
      const mc = r.monthly.get(m);
      // No entry at all, or entirely unpriced (rate-history gap for this
      // month) — either way there's no real cost figure to show; "£0.00"
      // here would misread as "free," not "no data."
      if (!mc || mc.totalReadings === 0 || mc.unpricedReadings === mc.totalReadings) return "—";
      return gbp(mc.totalPence);
    }),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i]!.length)));
  console.log(header.map((h, i) => pad(h, widths[i]!)).join("  "));
  console.log(widths.map((w) => "─".repeat(w)).join("  "));
  for (const row of rows) {
    console.log(row.map((cell, i) => (i === 0 ? pad(cell, widths[i]!) : padLeft(cell, widths[i]!))).join("  "));
  }
}

// ------------------------------------------------------------------ actual tariff

/**
 * Build the "what I was actually on" tariff from an account's agreement
 * history: fetch each agreement's rates and clip them to the window that
 * agreement was live. Returns undefined if nothing usable overlaps.
 */
export async function fetchActualTariff(
  client: OctopusClient,
  agreements: AccountAgreement[],
  periodFromIso: string,
  periodToIso: string,
  displayName = "Actual",
): Promise<TariffRates | undefined> {
  const windowFromMs = Date.parse(periodFromIso);
  const windowToMs = Date.parse(periodToIso);
  const parts: AgreementRates[] = [];

  for (const a of agreements) {
    const fromMs = Math.max(Date.parse(a.valid_from), windowFromMs);
    const toMs = Math.min(a.valid_to ? Date.parse(a.valid_to) : Number.POSITIVE_INFINITY, windowToMs);
    if (fromMs >= toMs) continue; // agreement outside the analysis window

    const parsed = parseTariffCode(a.tariff_code);
    if (!parsed || parsed.rateCount !== 1) {
      console.error(
        `  (skipping agreement ${a.tariff_code}: ${parsed ? "dual-rate tariffs not supported" : "unrecognised tariff code"})`,
      );
      continue;
    }
    try {
      const rates = await client.tariffRatesByCode(
        a.tariff_code,
        new Date(fromMs).toISOString(),
        new Date(toMs === Number.POSITIVE_INFINITY ? windowToMs : toMs).toISOString(),
        displayName,
      );
      parts.push({ rates, fromMs, toMs });
    } catch (err) {
      console.error(`  (skipping agreement ${a.tariff_code}: ${(err as Error).message.split("\n")[0]})`);
    }
  }

  if (parts.length === 0) return undefined;
  return stitchAgreements(parts, displayName);
}

// ------------------------------------------------------------------ chain fetch / as-at

/**
 * Fetch `spec`'s own product chain over an arbitrary window (not the
 * analysis window) and merge it — the shared fetch step behind both stress
 * replay and as-at repricing. Reuses the same tariffRates() fetch + disk
 * cache as every other rate pull.
 */
export async function fetchChainForWindow(
  client: OctopusClient,
  spec: TariffSpec,
  fuel: Fuel,
  region: string,
  fromIso: string,
  toIso: string,
  logPrefix: string,
): Promise<TariffRates | undefined> {
  const chain: TariffRates[] = [];
  for (const code of spec.productCodes) {
    try {
      chain.push(await client.tariffRates(code, fuel, region, fromIso, toIso, spec.displayName));
    } catch (err) {
      console.error(`  (${logPrefix}: skipping ${code}: ${(err as Error).message.split("\n")[0]})`);
    }
  }
  if (chain.length === 0) return undefined;
  return mergeTariffChain(chain, spec.displayName);
}

/**
 * Fetch `spec`'s own product chain over the as-at environment window
 * (`environmentMonths` calendar-month-aligned months ending the month before
 * `asAtMs`'s — see core/asat.ts's environmentWindow), then re-price
 * `readings` against it via asAtReprice (month-matched, with the heating-tier
 * fallback). Uses the exact same window the reprice itself will build, so
 * the fetch never has stale/mismatched bounds.
 */
export async function buildAsAtResult(
  client: OctopusClient,
  spec: TariffSpec,
  fuel: Fuel,
  region: string,
  asAtMs: number,
  environmentMonths: number,
  readings: ConsumptionReading[],
): Promise<AsAtResult | undefined> {
  const { fromMs, toMs } = environmentWindow(asAtMs, environmentMonths);
  const merged = await fetchChainForWindow(
    client,
    spec,
    fuel,
    region,
    new Date(fromMs).toISOString(),
    new Date(toMs).toISOString(),
    "as-at",
  );
  if (!merged) return undefined;
  return asAtReprice(readings, { ...merged, displayName: `${spec.displayName} (as-at)` }, { asAtMs, environmentMonths });
}

/**
 * Fixed-term products publish exactly one unit rate and one standing charge
 * for their whole term — no seasonal variation to month-match (asAtReprice)
 * or replay against a different historical window (stressReplay), so
 * stress and as-at collapse to the same flat projection as central. Skips
 * the separate rate-window fetches entirely: there's nothing they'd add,
 * and both would otherwise come back empty for a tariff that launched after
 * a stress/as-at window it predates (see FOLLOWUP: fixed-rate fast path).
 */
export function buildFixedResults(
  readings: ConsumptionReading[],
  effectiveTariff: TariffRates,
  spec: TariffSpec,
  includeStress: boolean,
): { central: SimulationResult; stress?: SimulationResult; asAt: AsAtResult } {
  const central = simulateTariff(readings, effectiveTariff);
  const stress = includeStress
    ? simulateTariff(readings, { ...effectiveTariff, displayName: `${spec.displayName} (stress)` })
    : undefined;
  const asAt: AsAtResult = {
    ...simulateTariff(readings, { ...effectiveTariff, displayName: `${spec.displayName} (as-at)` }),
    monthNotes: new Map(),
  };
  return { central, stress, asAt };
}

/** Print any seasonal-fallback notes an as-at result picked up, deduplicated by wording. */
export function printAsAtNotes(result: AsAtResult): void {
  const quiet = new Set<string>();
  const refused = new Set<string>();
  for (const note of result.monthNotes.values()) {
    (note.type === "quiet-fallback" ? quiet : refused).add(note.detail);
  }
  for (const detail of quiet) console.log(`  ℹ  ${result.tariff.displayName}: ${detail}`);
  for (const detail of refused) console.log(`  ⚠  ${result.tariff.displayName}: ${detail}`);
}
