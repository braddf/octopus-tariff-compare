/**
 * octopus-tariff-compare CLI.
 *
 * Usage: copy .env.example → .env, fill in your details, then:
 *   pnpm run compare
 *
 * Everything runs locally; your API key goes only to api.octopus.energy.
 */

import {
  assessCoverage,
  isFlatRateTariff,
  riskStats,
  simulateTariff,
  shiftPeakLoad,
  standoutDays,
  toOpenEndedFlatTariff,
  usageProfile,
} from "../core/simulate.ts";
import { buildStressRateLookup, stressReplay, type StressWindow } from "../core/stress.ts";
import { buildAsAtRateLookup, type AsAtResult } from "../core/asat.ts";
import type { ConsumptionReading, Fuel, RateInterval, SimulationResult, TariffRates } from "../core/types.ts";
import { OctopusClient, type AccountAgreement } from "./octopus.ts";
import {
  DEFAULT_ELEC_TARIFFS,
  DEFAULT_GAS_TARIFFS,
  mergeTariffChain,
  parseTariffSpecs,
  type TariffSpec,
} from "./tariffs.ts";
import {
  buildAsAtResult,
  buildFixedResults,
  fetchActualTariff,
  fetchChainForWindow,
  gbp,
  loadDotEnv,
  pad,
  padLeft,
  pct,
  printAsAtNotes,
  printComparisonTable,
  printMonthlyTable,
  required,
} from "./shared.ts";

/**
 * Maps a "special-pricing" SimulationResult (stress or as-at) to the
 * per-reading rate lookup that reproduces how it was priced — needed
 * wherever riskStats re-walks readings against r.tariff, since a plain
 * time-based lookup only works for a normally-priced (central) result.
 */
type SpecialRateLookups = Map<SimulationResult, (epochMs: number) => RateInterval | undefined>;

function printRiskTable(
  results: SimulationResult[],
  readings: ConsumptionReading[],
  specialRateLookups: SpecialRateLookups,
): void {
  const header = ["Tariff", "Worst month", "Worst 3mo", "σ/month", "p99 p/kWh", "kWh >40p"];
  const rows = results.map((r) => {
    const stats = riskStats(r, readings, r.tariff, 40, specialRateLookups.get(r));
    return [
      r.tariff.displayName,
      `${gbp(stats.worstMonthPence)} (${stats.worstMonthKey})`,
      gbp(stats.worstRolling3Pence),
      gbp(stats.monthlyStdDevPence),
      stats.p99HalfHourlyRatePence !== undefined ? stats.p99HalfHourlyRatePence.toFixed(1) : "—",
      stats.kwhAboveThreshold ? stats.kwhAboveThreshold.kwh.toFixed(0) : "—",
    ];
  });
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i]!.length)));
  console.log(header.map((h, i) => pad(h, widths[i]!)).join("  "));
  console.log(widths.map((w) => "─".repeat(w)).join("  "));
  for (const row of rows) {
    console.log(row.map((cell, i) => (i === 0 ? pad(cell, widths[i]!) : padLeft(cell, widths[i]!))).join("  "));
  }
}

function printStandoutDays(readings: ConsumptionReading[], results: SimulationResult[]): void {
  if (results.length === 0) return;
  const [actual, ...alternatives] = results;
  const days = standoutDays(readings, actual!, alternatives);
  console.log(`Cheapest day: ${days.cheapestDay.dateKey} (${gbp(days.cheapestDay.pence)})`);
  console.log(`Dearest day:  ${days.dearestDay.dateKey} (${gbp(days.dearestDay.pence)})`);
  console.log(
    `Biggest usage day: ${days.biggestUsageDay.dateKey} — ${days.biggestUsageDay.kwh.toFixed(1)} kWh ` +
      `(baseline ${days.biggestUsageDay.baselineKwh.toFixed(1)} kWh)`,
  );
  if (days.biggestGapDay) {
    const g = days.biggestGapDay;
    console.log(
      `Worst-timed day: on ${g.dateKey} you paid ${gbp(g.actualPence)} on ${actual!.tariff.displayName}; ` +
        `on ${g.bestAlternative} it'd have been ${gbp(g.bestAlternativePence)} — a ${gbp(g.gapPence)} gap.`,
    );
  }
}

interface FixOrFloatEntry {
  asAt?: AsAtResult;
  stress?: SimulationResult;
}

/**
 * The headline "fix or float" view (SPEC-v0.2-risk.md CLI wiring): as-at now
 * vs stress, side by side, per tariff. The insurance value of a fix is the
 * gap between where it sits (flat across both) and where the volatile
 * tariffs land under stress.
 *
 * A stress window only ever covers the calendar months it spans (2 for the
 * default crisis window), so it can never be a valid *annual* total —
 * scaling it up would be exactly the fake-scaling §D refuses to do. The
 * Stress column is therefore refused (same "insufficient data" convention as
 * assessCoverage) whenever the result isn't fully priced, and the honest,
 * always-comparable numbers are the worst-single-month lines underneath.
 */
function printFixOrFloatTable(
  entries: Map<string, FixOrFloatEntry>,
  readings: ConsumptionReading[],
  specialRateLookups: SpecialRateLookups,
  stressLabel: string,
): void {
  console.log(`\n═══ Fix-or-float: as-at now vs stress ═══`);
  const header = ["Tariff", "As-at now", `Stress (${stressLabel})`, "Δ (risk)"];
  const rows: string[][] = [];
  let worstAsAt: { name: string; pence: number; monthKey: string } | undefined;
  let worstStress: { name: string; pence: number; monthKey: string } | undefined;

  for (const [name, { asAt, stress }] of entries) {
    const asAtOk = asAt !== undefined && assessCoverage(asAt).annualisable;
    const stressOk = stress !== undefined && stress.unpricedReadings === 0;
    rows.push([
      name,
      asAtOk ? gbp(asAt!.totalPence) : "insufficient data",
      stressOk ? gbp(stress!.totalPence) : "insufficient data",
      asAtOk && stressOk ? gbp(stress!.totalPence - asAt!.totalPence) : "—",
    ]);

    if (asAt) {
      const stats = riskStats(asAt, readings, asAt.tariff, 40, specialRateLookups.get(asAt));
      if (!worstAsAt || stats.worstMonthPence > worstAsAt.pence) {
        worstAsAt = { name, pence: stats.worstMonthPence, monthKey: stats.worstMonthKey };
      }
    }
    if (stress) {
      const stats = riskStats(stress, readings, stress.tariff, 40, specialRateLookups.get(stress));
      if (!worstStress || stats.worstMonthPence > worstStress.pence) {
        worstStress = { name, pence: stats.worstMonthPence, monthKey: stats.worstMonthKey };
      }
    }
  }

  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i]!.length)));
  console.log(header.map((h, i) => pad(h, widths[i]!)).join("  "));
  console.log(widths.map((w) => "─".repeat(w)).join("  "));
  for (const row of rows) {
    console.log(row.map((cell, i) => (i === 0 ? pad(cell, widths[i]!) : padLeft(cell, widths[i]!))).join("  "));
  }
  console.log();
  if (worstAsAt) {
    console.log(`Worst single as-at month:  ${gbp(worstAsAt.pence)} (${worstAsAt.name}, ${worstAsAt.monthKey})`);
  }
  if (worstStress) {
    console.log(`Worst single stress month: ${gbp(worstStress.pence)} (${worstStress.name}, ${worstStress.monthKey})`);
  }
  console.log(
    `(Stress total is refused as an annual figure — a stress window only ever covers the\n` +
      ` calendar months it spans; the worst-month lines above are the honest comparison.\n` +
      ` Both assume no behaviour change and this household's actual weather-year.)`,
  );
}

// ------------------------------------------------------------- live catalogue

/**
 * Cross-check the hardcoded/configured comparison set against Octopus's live
 * product catalogue, so a newly-launched tariff (like Low SC in July 2026)
 * doesn't silently go uncompared. Informational only — never blocks the run.
 */
async function warnOnUncoveredTariffs(client: OctopusClient, specs: TariffSpec[]): Promise<void> {
  const configuredCodes = new Set(specs.flatMap((s) => s.productCodes));
  const now = Date.now();
  let products;
  try {
    products = await client.listProducts();
  } catch (err) {
    console.error(`  (couldn't fetch product catalogue for the coverage check: ${(err as Error).message})`);
    return;
  }
  const live = products.filter(
    (p) =>
      p.brand === "OCTOPUS_ENERGY" &&
      p.direction !== "EXPORT" &&
      !p.is_business &&
      !p.is_prepay &&
      p.available_to === null &&
      Date.parse(p.available_from ?? "") <= now,
  );
  const uncovered = live.filter((p) => !configuredCodes.has(p.code));
  if (uncovered.length > 0) {
    console.log(
      `⚠  Tariffs currently open to switch to but not in this comparison: ` +
        uncovered.map((p) => `${p.display_name} (${p.code})`).join(", ") +
        `.\n   Add them via ELEC_TARIFFS/GAS_TARIFFS in .env if relevant, or check they're just` +
        ` smart/prepay/EV variants that don't apply to you.\n`,
    );
  }
}

// ------------------------------------------------------------------ stress / as-at

/**
 * Fetch `spec`'s own product chain, but for the stress window's dates rather
 * than the analysis window, then re-price `readings` against it via
 * stressReplay (month + half-hour-of-day matching — see core/stress.ts).
 */
async function buildStressResult(
  client: OctopusClient,
  spec: TariffSpec,
  fuel: Fuel,
  region: string,
  window: StressWindow,
  readings: ConsumptionReading[],
): Promise<SimulationResult | undefined> {
  const merged = await fetchChainForWindow(
    client,
    spec,
    fuel,
    region,
    new Date(window.fromMs).toISOString(),
    new Date(window.toMs).toISOString(),
    "stress",
  );
  if (!merged) return undefined;
  return stressReplay(readings, { ...merged, displayName: `${spec.displayName} (stress)` }, window);
}

// ------------------------------------------------------------------ main

async function main(): Promise<void> {
  loadDotEnv();

  const apiKey = required("OCTOPUS_API_KEY");
  const mpan = required("ELEC_MPAN");
  const elecSerial = required("ELEC_SERIAL");
  const mprn = process.env.GAS_MPRN;
  const gasSerial = process.env.GAS_SERIAL;
  const gasUnits = (process.env.GAS_UNITS ?? "m3") as "m3" | "kwh";
  const calorificValue = Number(process.env.GAS_CALORIFIC_VALUE ?? "39.5");

  // Round the default window to UTC day boundaries: the window is baked into
  // every request URL, so a stable window keeps the disk cache valid across runs.
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const defaultFrom = new Date(today);
  defaultFrom.setUTCFullYear(defaultFrom.getUTCFullYear() - 2);
  const periodFrom = process.env.PERIOD_FROM ?? defaultFrom.toISOString();
  const periodTo = process.env.PERIOD_TO ?? today.toISOString();

  const staleDays = Math.floor((today.getTime() - Date.parse(periodTo)) / 86_400_000);
  if (staleDays > 7) {
    console.log(
      `⚠  PERIOD_TO is ${staleDays} days ago — recent usage is excluded. ` +
        `Bump it in .env (today is ${today.toISOString().slice(0, 10)}) to include it.`,
    );
  }

  const client = new OctopusClient({
    apiKey,
    cacheDir: process.env.CACHE_DIR ?? ".cache",
    verbose: process.env.VERBOSE === "1",
  });

  const region = process.env.REGION
    ? process.env.REGION.toUpperCase()
    : await client.regionForPostcode(required("POSTCODE"));

  console.log(`\nAnalysis window: ${periodFrom} → ${periodTo}   (region ${region})\n`);

  // Stress window: re-price your usual consumption using a *different*
  // historical rate window's actual rates (see core/stress.ts). Defaults to
  // the wholesale-crisis peak (Dec 2022–Jan 2023) — verified fetchable for
  // SVT/Agile/Tracker in region L and, unlike a "recent" window, genuinely
  // volatile. Set STRESS_FROM=off to disable.
  const stressFrom = process.env.STRESS_FROM ?? "2022-12-01T00:00:00Z";
  const stressWindow: StressWindow | undefined =
    stressFrom === "off"
      ? undefined
      : {
          label: "Wholesale crisis peak (Dec 2022–Jan 2023)",
          fromMs: Date.parse(stressFrom),
          toMs: Date.parse(process.env.STRESS_TO ?? "2023-02-01T00:00:00Z"),
        };
  if (stressWindow) {
    console.log(`Stress window: ${stressWindow.label} — set STRESS_FROM=off to disable.\n`);
  }

  // As-at environment: re-price consumption on the most recent equivalent-
  // month rates (see core/asat.ts). AS_AT_DATE pins it for reproducibility;
  // defaults to now, which is expected to drift run-to-run as new rate data
  // appears (that's the estimate improving, not instability).
  const asAtDateEnv = process.env.AS_AT_DATE;
  const asAtMs = asAtDateEnv ? Date.parse(asAtDateEnv) : Date.now();
  const environmentMonths = 12;
  console.log(
    `As-at date: ${new Date(asAtMs).toISOString().slice(0, 10)}` +
      (asAtDateEnv ? " (pinned via AS_AT_DATE)" : " (today — set AS_AT_DATE to pin for reproducibility)") +
      "\n",
  );

  // Per-result rate lookups for stress/as-at rows, keyed by the exact
  // SimulationResult object — riskStats needs these to re-walk readings the
  // same way stressReplay/asAtReprice priced them (see printRiskTable).
  const specialRateLookups: SpecialRateLookups = new Map();

  const elecSpecs: TariffSpec[] = process.env.ELEC_TARIFFS
    ? parseTariffSpecs(process.env.ELEC_TARIFFS, "electricity")
    : DEFAULT_ELEC_TARIFFS;
  const gasSpecs: TariffSpec[] = process.env.GAS_TARIFFS
    ? parseTariffSpecs(process.env.GAS_TARIFFS, "gas")
    : DEFAULT_GAS_TARIFFS;
  await warnOnUncoveredTariffs(client, [...elecSpecs, ...gasSpecs]);

  // ------------------------------------------------- account agreement history
  let elecAgreements: AccountAgreement[] = [];
  let gasAgreements: AccountAgreement[] = [];
  if (process.env.ACCOUNT_NUMBER) {
    console.log("Fetching account agreement history…");
    const account = await client.account(process.env.ACCOUNT_NUMBER);
    const points = account.properties.flatMap((p) => p.electricity_meter_points ?? []);
    const gasPoints = account.properties.flatMap((p) => p.gas_meter_points ?? []);
    const elecPoint = points.find((p) => p.mpan === mpan && !p.is_export);
    if (elecPoint) {
      elecAgreements = elecPoint.agreements;
    } else {
      console.error(
        `  ⚠ MPAN ${mpan} not found on account (has: ${points.map((p) => p.mpan).join(", ") || "none"})`,
      );
    }
    if (mprn) {
      const gasPoint = gasPoints.find((p) => p.mprn === mprn);
      if (gasPoint) {
        gasAgreements = gasPoint.agreements;
      } else {
        console.error(
          `  ⚠ MPRN ${mprn} not found on account (has: ${gasPoints.map((p) => p.mprn).join(", ") || "none"})`,
        );
      }
    }
  }

  // ----------------------------------------------------------- electricity
  console.log("Fetching electricity consumption…");
  const elec = await client.electricityConsumption(mpan, elecSerial, periodFrom, periodTo);
  if (elec.length === 0) {
    console.error(
      "No electricity consumption returned. Check MPAN/serial, and that half-hourly " +
        "smart meter data is enabled on your account.",
    );
    process.exit(1);
  }

  const profile = usageProfile(elec);
  console.log(`\n═══ Electricity usage profile ═══`);
  console.log(`Readings: ${elec.length}  (${profile.days} days)`);
  console.log(`Total: ${profile.totalKwh.toFixed(0)} kWh   Avg/day: ${profile.avgDailyKwh.toFixed(1)} kWh`);
  console.log(`Peak-window share (16:00–19:00): ${pct(profile.peakShare)}`);
  console.log(`Overnight share (00:00–07:00):   ${pct(profile.overnightShare)}`);
  console.log(
    `(A uniform load would put 12.5% in the peak window. The further above that you are,\n` +
      ` the worse time-of-use tariffs will treat you as-is.)\n`,
  );

  const elecResults: SimulationResult[] = [];
  if (elecAgreements.length > 0) {
    const actual = await fetchActualTariff(client, elecAgreements, periodFrom, periodTo);
    if (actual) elecResults.push(simulateTariff(elec, actual));
    else console.error("  ⚠ No usable electricity agreements in the window; falling back to first tariff as baseline.");
  }
  let agileTariff: TariffRates | undefined;
  const elecFixOrFloat = new Map<string, FixOrFloatEntry>();
  for (const spec of elecSpecs) {
    console.log(`Pricing ${spec.displayName}…`);
    const chain: TariffRates[] = [];
    for (const code of spec.productCodes) {
      try {
        chain.push(
          await client.tariffRates(code, "electricity", region, periodFrom, periodTo, spec.displayName),
        );
      } catch (err) {
        console.error(`  (skipping ${code}: ${(err as Error).message.split("\n")[0]})`);
      }
    }
    if (chain.length === 0) {
      console.error(`  No rate data for ${spec.displayName}; skipping.`);
      continue;
    }
    const merged = mergeTariffChain(chain, spec.displayName);
    if (spec.displayName.toLowerCase().includes("agile")) agileTariff = merged;
    const flat = isFlatRateTariff(merged);
    const effectiveTariff = flat ? toOpenEndedFlatTariff(merged) : merged;
    const central = simulateTariff(elec, effectiveTariff);
    elecResults.push(central);
    const fixOrFloat: FixOrFloatEntry = {};
    elecFixOrFloat.set(spec.displayName, fixOrFloat);

    if (flat) {
      const fixed = buildFixedResults(elec, effectiveTariff, spec, stressWindow !== undefined);
      if (fixed.stress) {
        elecResults.push(fixed.stress);
        fixOrFloat.stress = fixed.stress;
      }
      elecResults.push(fixed.asAt);
      fixOrFloat.asAt = fixed.asAt;
    } else {
      if (stressWindow) {
        const stressed = await buildStressResult(client, spec, "electricity", region, stressWindow, elec);
        if (stressed) {
          if (stressed.unpricedReadings === 0 && stressed.totalPence <= central.totalPence) {
            console.error(
              `  ⚠ Stress result for ${spec.displayName} isn't worse than central — check the stress ` +
                `window's product coverage before trusting it.`,
            );
          }
          elecResults.push(stressed);
          specialRateLookups.set(stressed, buildStressRateLookup(stressed.tariff, stressWindow));
          fixOrFloat.stress = stressed;
        }
      }

      const asAt = await buildAsAtResult(client, spec, "electricity", region, asAtMs, environmentMonths, elec);
      if (asAt) {
        elecResults.push(asAt);
        specialRateLookups.set(asAt, buildAsAtRateLookup(asAt.tariff, { asAtMs, environmentMonths }));
        printAsAtNotes(asAt);
        fixOrFloat.asAt = asAt;
      }
    }
  }

  console.log(`═══ Electricity: what the last ${profile.days} days would have cost ═══`);
  printComparisonTable(elecResults);

  console.log(`\n═══ Electricity: monthly breakdown ═══`);
  printMonthlyTable(elecResults);

  console.log(`\n═══ Electricity: risk (spread of outcomes, not just the mean) ═══`);
  printRiskTable(elecResults, elec, specialRateLookups);
  console.log();
  printStandoutDays(elec, elecResults);

  if (stressWindow) printFixOrFloatTable(elecFixOrFloat, elec, specialRateLookups, stressWindow.label);

  // Optional validation against the tariff you were actually on.
  if (process.env.CURRENT_ELEC_PRODUCT) {
    try {
      const actual = await client.tariffRates(
        process.env.CURRENT_ELEC_PRODUCT,
        "electricity",
        region,
        periodFrom,
        periodTo,
        `Your actual (${process.env.CURRENT_ELEC_PRODUCT})`,
      );
      const sim = simulateTariff(elec, actual);
      console.log(
        `\nValidation: simulated cost on your actual tariff = ${gbp(sim.totalPence)}. ` +
          `Compare this to your real bills over the same window — it should match within ~2%.\n` +
          `If it doesn't, distrust everything above and check GAS_UNITS/region/tariff codes.`,
      );
    } catch (err) {
      console.error(`Validation tariff fetch failed: ${(err as Error).message}`);
    }
  }

  // Load-shift sensitivity on Agile.
  if (agileTariff) {
    console.log(`\n═══ Agile load-shift sensitivity ═══`);
    console.log(`(moving a share of your 16:00–19:00 usage into each day's cheapest 4 hours)`);
    for (const fraction of [0.1, 0.25, 0.5]) {
      const shifted = shiftPeakLoad(elec, agileTariff, fraction);
      const sim = simulateTariff(shifted, agileTariff);
      console.log(`  Shift ${pct(fraction)} of peak load → Agile total ${gbp(sim.totalPence)}`);
    }
  }

  // ------------------------------------------------------------------- gas
  if (mprn && gasSerial) {
    console.log(`\nFetching gas consumption…`);
    const gas = await client.gasConsumption(mprn, gasSerial, periodFrom, periodTo, gasUnits, calorificValue);
    if (gas.length === 0) {
      console.error("No gas consumption returned; skipping gas comparison.");
    } else {
      const gasProfile = usageProfile(gas);
      console.log(
        `Gas total: ${gasProfile.totalKwh.toFixed(0)} kWh over ${gasProfile.days} days ` +
          `(units=${gasUnits}${gasUnits === "m3" ? `, CV=${calorificValue}` : ""})`,
      );
      if (gasProfile.avgDailyKwh > 150 || gasProfile.avgDailyKwh < 2) {
        console.log(
          `⚠  Avg ${gasProfile.avgDailyKwh.toFixed(1)} kWh/day looks implausible for a home — ` +
            `GAS_UNITS is probably wrong (SMETS2 meters report m³, SMETS1 report kWh).`,
        );
      }

      const gasResults: SimulationResult[] = [];
      if (gasAgreements.length > 0) {
        const actual = await fetchActualTariff(client, gasAgreements, periodFrom, periodTo);
        if (actual) gasResults.push(simulateTariff(gas, actual));
        else console.error("  ⚠ No usable gas agreements in the window; falling back to first tariff as baseline.");
      }
      const gasFixOrFloat = new Map<string, FixOrFloatEntry>();
      for (const spec of gasSpecs) {
        console.log(`Pricing ${spec.displayName}…`);
        const chain: TariffRates[] = [];
        for (const code of spec.productCodes) {
          try {
            chain.push(await client.tariffRates(code, "gas", region, periodFrom, periodTo, spec.displayName));
          } catch (err) {
            console.error(`  (skipping ${code}: ${(err as Error).message.split("\n")[0]})`);
          }
        }
        if (chain.length === 0) continue;
        const merged = mergeTariffChain(chain, spec.displayName);
        const flat = isFlatRateTariff(merged);
        const effectiveTariff = flat ? toOpenEndedFlatTariff(merged) : merged;
        const central = simulateTariff(gas, effectiveTariff);
        gasResults.push(central);
        const fixOrFloat: FixOrFloatEntry = {};
        gasFixOrFloat.set(spec.displayName, fixOrFloat);

        if (flat) {
          const fixed = buildFixedResults(gas, effectiveTariff, spec, stressWindow !== undefined);
          if (fixed.stress) {
            gasResults.push(fixed.stress);
            fixOrFloat.stress = fixed.stress;
          }
          gasResults.push(fixed.asAt);
          fixOrFloat.asAt = fixed.asAt;
        } else {
          if (stressWindow) {
            const stressed = await buildStressResult(client, spec, "gas", region, stressWindow, gas);
            if (stressed) {
              if (stressed.unpricedReadings === 0 && stressed.totalPence <= central.totalPence) {
                console.error(
                  `  ⚠ Stress result for ${spec.displayName} isn't worse than central — check the stress ` +
                    `window's product coverage before trusting it.`,
                );
              }
              gasResults.push(stressed);
              specialRateLookups.set(stressed, buildStressRateLookup(stressed.tariff, stressWindow));
              fixOrFloat.stress = stressed;
            }
          }

          const asAt = await buildAsAtResult(client, spec, "gas", region, asAtMs, environmentMonths, gas);
          if (asAt) {
            gasResults.push(asAt);
            specialRateLookups.set(asAt, buildAsAtRateLookup(asAt.tariff, { asAtMs, environmentMonths }));
            printAsAtNotes(asAt);
            fixOrFloat.asAt = asAt;
          }
        }
      }

      console.log(`\n═══ Gas: what the same window would have cost ═══`);
      printComparisonTable(gasResults);
      console.log(`\n═══ Gas: monthly breakdown ═══`);
      printMonthlyTable(gasResults);

      console.log(`\n═══ Gas: risk (spread of outcomes, not just the mean) ═══`);
      printRiskTable(gasResults, gas, specialRateLookups);
      console.log();
      printStandoutDays(gas, gasResults);

      if (stressWindow) printFixOrFloatTable(gasFixOrFloat, gas, specialRateLookups, stressWindow.label);
    }
  } else {
    console.log(`\n(Gas skipped — set GAS_MPRN and GAS_SERIAL to include it.)`);
  }

  console.log(
    `\nCaveats: past ≠ future; tariff availability changes (check octopus.energy for what's\n` +
      `open to switch to today); Agile results assume zero behaviour change unless noted; as-at\n` +
      `reflects the last ${environmentMonths} complete calendar months of published rates (the current,\n` +
      `still-in-progress month is excluded) — if the price cap or wholesale prices have recently\n` +
      `stepped, as-at lags reality until enough new-regime months accumulate to month-match against.\n`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
