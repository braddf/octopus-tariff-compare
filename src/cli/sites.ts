/**
 * Account-driven multi-site runner (stage 1: data plumbing, no dispatch).
 * Enumerates every account each API key can see, then every property and
 * meter point on it, and reports per site — never blended. Run with
 * `tsx src/cli/sites.ts`.
 */

import {
  isFlatRateTariff,
  simulateTariff,
  toOpenEndedFlatTariff,
  usageProfile,
} from "../core/simulate.ts";
import type { ConsumptionReading, SimulationResult } from "../core/types.ts";
import {
  OctopusClient,
  enumerateAccounts,
  fetchAccountGraphQL,
  type AccountProperty,
  type ElectricityMeterPoint,
  type GasMeterPoint,
} from "./octopus.ts";
import {
  accountFromGraphQL,
  agreementsWithoutUnitRates,
  mergeSerialReadings,
  regionFromAgreements,
  siteLabel,
  splitMeterPoints,
} from "./sitemodel.ts";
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
} from "./shared.ts";
import {
  DEFAULT_ELEC_TARIFFS,
  mergeTariffChain,
  parseTariffSpecs,
  type TariffSpec,
} from "./tariffs.ts";

const DAY_MS = 86_400_000;

const IMPORT_ONLY_NOTE =
  "⚠ import only — demand not reconstructed: PV behind the meter means these readings are what was " +
  "BOUGHT, not what the site NEEDED (demand = import + generation − export; no generation series ingested yet)";

interface RunContext {
  fromIso: string;
  toIso: string;
  fromMs: number;
  toMs: number;
  windowDays: number;
  asAtMs: number;
  environmentMonths: number;
  specs: TariffSpec[];
  cacheDir: string;
  verbose: boolean;
}

interface SiteSummary {
  label: string;
  windowDays: number;
  importKwh: number;
  /** Actual-tariff cost summed over import points; undefined once any point is unpriced or has no baseline. */
  importPence: number | undefined;
  importAnalysed: boolean;
  exportKwh: number;
  exportRevenuePence: number | undefined;
  exportStandingPence: number;
  exportAnalysed: boolean;
  candidatesPriced: number;
}

function newSummary(label: string, windowDays: number): SiteSummary {
  return {
    label,
    windowDays,
    importKwh: 0,
    importPence: 0,
    importAnalysed: false,
    exportKwh: 0,
    exportRevenuePence: 0,
    exportStandingPence: 0,
    exportAnalysed: false,
    candidatesPriced: 0,
  };
}

const sumKwh = (rs: ConsumptionReading[]): number => rs.reduce((s, r) => s + r.kwh, 0);

const firstLine = (err: unknown): string => (err instanceof Error ? err.message : String(err)).split("\n")[0]!;

/** Fetch every serial on the point and merge the ones that returned data. */
async function fetchPointReadings(
  client: OctopusClient,
  point: ElectricityMeterPoint,
  ctx: RunContext,
): Promise<ConsumptionReading[]> {
  const serials = (point.meters ?? []).map((m) => m.serial_number);
  if (serials.length === 0) {
    console.log(`  ⚠ MPAN ${point.mpan}: no meters listed on the account; skipping.`);
    return [];
  }
  const withData: Array<{ serial: string; readings: ConsumptionReading[] }> = [];
  for (const serial of serials) {
    try {
      const readings = await client.electricityConsumption(point.mpan, serial, ctx.fromIso, ctx.toIso);
      if (readings.length > 0) withData.push({ serial, readings });
    } catch (err) {
      console.log(`  ⚠ MPAN ${point.mpan} serial ${serial}: ${firstLine(err)}`);
    }
  }
  const merged = mergeSerialReadings(withData.map((w) => w.readings));
  if (merged.length === 0) {
    console.log(`  ⚠ MPAN ${point.mpan}: no readings from ${serials.length} serial(s) (${serials.join(", ")}).`);
    return [];
  }
  const spanDays = Math.round((merged[merged.length - 1]!.endMs - merged[0]!.startMs) / DAY_MS);
  console.log(
    `  Serial(s) with data: ${withData.map((w) => `${w.serial} (${w.readings.length})`).join(", ")} of ` +
      `${serials.length} — ${merged.length} readings over ${spanDays} days`,
  );
  return merged;
}

async function resolveRegion(
  client: OctopusClient,
  point: ElectricityMeterPoint,
  property: AccountProperty,
): Promise<string | undefined> {
  const fromAgreements = regionFromAgreements(point.agreements);
  if (fromAgreements) return fromAgreements;
  if (process.env.REGION) return process.env.REGION.toUpperCase();
  if (!property.postcode) return undefined;
  try {
    return await client.regionForPostcode(property.postcode);
  } catch (err) {
    console.log(`  ⚠ region lookup for ${property.postcode} failed: ${firstLine(err)}`);
    return undefined;
  }
}

async function analyseImport(
  client: OctopusClient,
  point: ElectricityMeterPoint,
  property: AccountProperty,
  ctx: RunContext,
  summary: SiteSummary,
): Promise<void> {
  console.log(`\n── Import MPAN ${point.mpan} ──`);
  const readings = await fetchPointReadings(client, point, ctx);
  if (readings.length === 0) return;

  const profile = usageProfile(readings);
  summary.importAnalysed = true;
  summary.importKwh += profile.totalKwh;
  console.log(`  Readings: ${readings.length}  (${profile.days} days)`);
  console.log(`  Total: ${profile.totalKwh.toFixed(0)} kWh   Avg/day: ${profile.avgDailyKwh.toFixed(1)} kWh`);
  console.log(`  Peak-window share (16:00–19:00): ${pct(profile.peakShare)}`);
  console.log(`  Overnight share (00:00–07:00):   ${pct(profile.overnightShare)}`);

  const region = await resolveRegion(client, point, property);
  if (!region) {
    console.log("  ⚠ No region (no parseable agreement, REGION, or postcode lookup); skipping pricing.");
    summary.importPence = undefined;
    return;
  }

  const results: SimulationResult[] = [];
  const actual = await fetchActualTariff(client, point.agreements, ctx.fromIso, ctx.toIso);
  if (actual) {
    for (const code of agreementsWithoutUnitRates(point.agreements, actual, ctx.fromMs, ctx.toMs)) {
      console.log(
        `  ℹ  ${code}: no unit rates fetched for this agreement (Intelligent Octopus Go publishes none) — ` +
          `Actual is unpriced over its window.`,
      );
    }
    const baseline = simulateTariff(readings, actual);
    results.push(baseline);
    if (summary.importPence !== undefined && baseline.unpricedReadings === 0) {
      summary.importPence += baseline.totalPence;
    } else {
      summary.importPence = undefined;
    }
  } else {
    console.log("  ⚠ No usable agreements in the window; the first candidate stands in as baseline.");
    summary.importPence = undefined;
  }

  let candidates = 0;
  for (const spec of ctx.specs) {
    console.log(`  Pricing ${spec.displayName}…`);
    try {
      const chain = await fetchChainForWindow(client, spec, "electricity", region, ctx.fromIso, ctx.toIso, "pricing");
      if (!chain) {
        console.log(`  ⚠ No rate data for ${spec.displayName}; skipping.`);
        continue;
      }
      const merged = mergeTariffChain([chain], spec.displayName);
      const flat = isFlatRateTariff(merged);
      const effective = flat ? toOpenEndedFlatTariff(merged) : merged;
      const central = simulateTariff(readings, effective);
      results.push(central);
      if (central.unpricedReadings === 0) candidates++;
      if (flat) {
        results.push(buildFixedResults(readings, effective, spec, false).asAt);
      } else {
        const asAt = await buildAsAtResult(
          client,
          spec,
          "electricity",
          region,
          ctx.asAtMs,
          ctx.environmentMonths,
          readings,
        );
        if (asAt) {
          results.push(asAt);
          printAsAtNotes(asAt);
        }
      }
    } catch (err) {
      console.log(`  ⚠ ${spec.displayName} failed: ${firstLine(err)}`);
    }
  }
  summary.candidatesPriced = Math.max(summary.candidatesPriced, candidates);

  if (results.length === 0) return;
  console.log(`\n  ═══ ${profile.days} days on each tariff ═══`);
  printComparisonTable(results);
  console.log(`\n  ═══ Monthly breakdown ═══`);
  printMonthlyTable(results);
}

async function analyseExport(
  client: OctopusClient,
  point: ElectricityMeterPoint,
  ctx: RunContext,
  summary: SiteSummary,
): Promise<void> {
  console.log(`\n── Export MPAN ${point.mpan} (own series, not netted into the tables above) ──`);
  const readings = await fetchPointReadings(client, point, ctx);
  if (readings.length === 0) return;

  const kwh = sumKwh(readings);
  summary.exportAnalysed = true;
  summary.exportKwh += kwh;
  console.log(`  Exported: ${kwh.toFixed(0)} kWh over ${readings.length} readings`);

  const tariff =
    point.agreements.length > 0
      ? await fetchActualTariff(client, point.agreements, ctx.fromIso, ctx.toIso, "Export (actual)")
      : undefined;
  if (!tariff || tariff.unitRates.length === 0) {
    console.log(
      point.agreements.length === 0
        ? `  ⚠ No export agreement on this MPAN: ${kwh.toFixed(0)} kWh exported unpaid.`
        : `  ⚠ No export rates fetched for ${point.agreements.map((a) => a.tariff_code).join(", ")}: ` +
            `${kwh.toFixed(0)} kWh exported unpriced.`,
    );
    summary.exportRevenuePence = undefined;
    return;
  }

  const result = simulateTariff(readings, tariff);
  console.log(`  Revenue: ${gbp(result.unitCostPence)}   Effective: ${(result.unitCostPence / kwh || 0).toFixed(2)} p/kWh`);
  if (result.unpricedReadings > 0) {
    console.log(`  ⚠ ${result.unpricedReadings} of ${result.totalReadings} export readings had no rate data — revenue is understated.`);
    summary.exportRevenuePence = undefined;
  } else if (summary.exportRevenuePence !== undefined) {
    summary.exportRevenuePence += result.unitCostPence;
  }
  if (result.standingChargePence > 0) {
    console.log(
      `  ⚠ export MPAN carries a standing charge (${gbp(result.standingChargePence)} over the window) — verify on a bill.`,
    );
    summary.exportStandingPence += result.standingChargePence;
  }
}

function printGas(points: GasMeterPoint[]): void {
  for (const g of points) {
    const serials = (g.meters ?? []).map((m) => m.serial_number).join(", ") || "none listed";
    console.log(
      `\n── Gas MPRN ${g.mprn} (serials: ${serials}) ──\n` +
        `  ℹ gas not analysed in multi-site mode — use pnpm run compare (single-site) for gas`,
    );
  }
}

function printNet(s: SiteSummary): void {
  if (!s.importAnalysed || !s.exportAnalysed) return;
  if (s.importPence !== undefined && s.exportRevenuePence !== undefined) {
    const net = s.importPence - s.exportRevenuePence;
    console.log(
      `\n  Net: import cost ${gbp(s.importPence)} − export revenue ${gbp(s.exportRevenuePence)} = ` +
        `net ${gbp(net)} over the window` +
        (s.exportStandingPence > 0
          ? ` (excludes ${gbp(s.exportStandingPence)} export standing charge, unverified)`
          : ""),
    );
  } else {
    console.log(
      `\n  Net not computed: ` +
        `import cost ${s.importPence !== undefined ? gbp(s.importPence) : "has gaps"}, ` +
        `export revenue ${s.exportRevenuePence !== undefined ? gbp(s.exportRevenuePence) : "has gaps or is unpriced"}.`,
    );
  }
}

async function analyseSite(
  client: OctopusClient,
  accountNumber: string,
  property: AccountProperty,
  label: string,
  ctx: RunContext,
): Promise<SiteSummary> {
  const summary = newSummary(label, ctx.windowDays);
  const { imports, exports } = splitMeterPoints(property);
  for (const point of imports) await analyseImport(client, point, property, ctx, summary);
  console.log(`\n${IMPORT_ONLY_NOTE}`);
  for (const point of exports) await analyseExport(client, point, ctx, summary);
  printNet(summary);
  printGas(property.gas_meter_points ?? []);
  return summary;
}

function printSummary(summaries: SiteSummary[], failures: string[]): void {
  console.log(`\n═══ Summary by site ═══`);
  if (summaries.length > 0) {
    const header = ["Site", "Days", "Import kWh", "Import cost", "Export kWh", "Export rev", "Priced"];
    const rows = summaries.map((s) => [
      s.label,
      String(s.windowDays),
      s.importAnalysed ? s.importKwh.toFixed(0) : "—",
      !s.importAnalysed ? "—" : s.importPence !== undefined ? gbp(s.importPence) : "gaps",
      s.exportAnalysed ? s.exportKwh.toFixed(0) : "—",
      !s.exportAnalysed ? "—" : s.exportRevenuePence !== undefined ? gbp(s.exportRevenuePence) : "unpriced",
      String(s.candidatesPriced),
    ]);
    const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
    console.log(header.map((h, i) => (i === 0 ? pad(h, widths[i]!) : padLeft(h, widths[i]!))).join("  "));
    console.log(widths.map((w) => "─".repeat(w)).join("  "));
    for (const r of rows) {
      console.log(r.map((c, i) => (i === 0 ? pad(c, widths[i]!) : padLeft(c, widths[i]!))).join("  "));
    }
    console.log(`(Import cost is on the Actual tariff; "Priced" counts candidate tariffs with full rate coverage. Import only — demand not reconstructed.)`);
  } else {
    console.log("No sites analysed.");
  }
  if (failures.length > 0) {
    console.log(`\n⚠ ${failures.length} failure(s):`);
    for (const f of failures) console.log(`  - ${f}`);
  }
}

async function main(): Promise<void> {
  loadDotEnv();

  const keyNames = (process.env.SITE_API_KEYS ?? "OCTOPUS_API_KEY")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  // UTC day boundaries keep request URLs, and so the disk cache, stable across runs.
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const defaultFrom = new Date(today);
  defaultFrom.setUTCFullYear(defaultFrom.getUTCFullYear() - 2);
  const fromIso = process.env.PERIOD_FROM ?? defaultFrom.toISOString();
  const toIso = process.env.PERIOD_TO ?? today.toISOString();
  const fromMs = Date.parse(fromIso);
  const toMs = Date.parse(toIso);

  const asAtDateEnv = process.env.AS_AT_DATE;
  const ctx: RunContext = {
    fromIso,
    toIso,
    fromMs,
    toMs,
    windowDays: Math.round((toMs - fromMs) / DAY_MS),
    asAtMs: asAtDateEnv ? Date.parse(asAtDateEnv) : Date.now(),
    environmentMonths: 12,
    specs: process.env.ELEC_TARIFFS
      ? parseTariffSpecs(process.env.ELEC_TARIFFS, "electricity")
      : DEFAULT_ELEC_TARIFFS,
    cacheDir: process.env.CACHE_DIR ?? ".cache",
    verbose: process.env.VERBOSE === "1",
  };
  const filter = process.env.SITE_FILTER?.trim().toLowerCase();

  console.log(`\nAnalysis window: ${fromIso} → ${toIso}  (${ctx.windowDays} days)`);
  console.log(
    `As-at date: ${new Date(ctx.asAtMs).toISOString().slice(0, 10)}` +
      (asAtDateEnv ? " (pinned via AS_AT_DATE)" : " (today — set AS_AT_DATE to pin for reproducibility)"),
  );

  const summaries: SiteSummary[] = [];
  const failures: string[] = [];
  const skipped: string[] = [];

  for (const keyName of keyNames) {
    const apiKey = process.env[keyName];
    if (!apiKey) {
      console.log(`\n⚠ ${keyName} is not set; skipping.`);
      continue;
    }
    console.log(`\n═══ API key ${keyName} ═══`);
    let accounts: Awaited<ReturnType<typeof enumerateAccounts>>;
    try {
      accounts = await enumerateAccounts(apiKey);
    } catch (err) {
      failures.push(`${keyName}: account enumeration failed: ${firstLine(err)}`);
      console.log(`⚠ ${failures[failures.length - 1]}`);
      continue;
    }
    console.log(`Accounts: ${accounts.map((a) => a.number + (a.status ? ` (${a.status})` : "")).join(", ") || "none"}`);

    // The client must use the key that owns the account.
    const client = new OctopusClient({ apiKey, cacheDir: ctx.cacheDir, verbose: ctx.verbose });
    for (const { number } of accounts) {
      let properties: AccountProperty[];
      try {
        properties = (await client.account(number)).properties;
      } catch (restErr) {
        // Some accounts 500 on the REST endpoint (A-ACF57023 does, likely over
        // a half-registered export MPAN); GraphQL serves the same data fine.
        console.log(`⚠ account ${number}: REST failed (${firstLine(restErr)}) — falling back to GraphQL.`);
        try {
          const mapped = accountFromGraphQL(number, await fetchAccountGraphQL(apiKey, number));
          for (const mpan of mapped.skippedMpans) {
            console.log(
              `  ⚠ MPAN ${mpan}: no meters and no agreements — likely an in-progress registration; skipping.`,
            );
          }
          properties = mapped.account.properties;
        } catch (gqlErr) {
          failures.push(`account ${number}: REST: ${firstLine(restErr)}; GraphQL: ${firstLine(gqlErr)}`);
          console.log(`⚠ ${failures[failures.length - 1]}`);
          continue;
        }
      }
      for (const property of properties) {
        const label = siteLabel(number, property);
        if (filter && !number.toLowerCase().includes(filter) && !label.toLowerCase().includes(filter)) {
          skipped.push(label);
          continue;
        }
        console.log(`\n═══ ${label} ═══`);
        try {
          summaries.push(await analyseSite(client, number, property, label, ctx));
        } catch (err) {
          failures.push(`${label}: ${firstLine(err)}`);
          console.log(`⚠ site failed: ${firstLine(err)}`);
        }
      }
    }
  }

  if (skipped.length > 0) console.log(`\nℹ SITE_FILTER skipped: ${skipped.join("; ")}`);
  printSummary(summaries, failures);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
