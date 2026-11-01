/**
 * Solar disaggregation runner: pulls 5-minute inverter data from SolisCloud
 * for every station the API credentials can see, aggregates to half-hourly
 * energy flows, and reports per station per month. Run with
 * `pnpm run solar` (SOLIS_API_ID / SOLIS_API_SECRET in .env).
 *
 * Where SOLIS_OCTOPUS_MAP ties a station to an Octopus account, the grid
 * import/export the inverter saw is cross-checked against the smart meter's
 * half-hourly readings — the validation that makes the load series
 * trustworthy enough to backtest tariffs against true demand.
 */

import { aggregateHalfHourly, totalKwh, SAMPLES_PER_HALF_HOUR, type SolarHalfHour } from "../core/solar.ts";
import { londonBucket, londonDateKey } from "../core/time.ts";
import type { ConsumptionReading } from "../core/types.ts";
import { OctopusClient, type ElectricityMeterPoint } from "./octopus.ts";
import { loadDotEnv, pad, padLeft, pct, required } from "./shared.ts";
import { SolisClient, type SolisStation } from "./solis.ts";

const DAY_MS = 86_400_000;

// ------------------------------------------------------------- date walking

/** London date keys from `fromMs` to `toMs` inclusive. */
function dateKeysBetween(fromMs: number, toMs: number): string[] {
  const keys: string[] = [];
  // Walk at noon-ish steps so DST shifts can't skip or repeat a day key.
  let cursor = fromMs;
  let key = londonDateKey(cursor);
  const lastKey = londonDateKey(toMs);
  while (key <= lastKey) {
    keys.push(key);
    cursor += DAY_MS;
    const next = londonDateKey(cursor);
    if (next === key) cursor += DAY_MS / 2; // paranoia; never expected
    key = londonDateKey(cursor);
  }
  return keys;
}

// ------------------------------------------------------------------ monthly

interface MonthRow {
  yearMonth: string;
  pv: number;
  load: number;
  imp: number;
  exp: number;
  chg: number;
  dis: number;
  halfHours: number;
  samples: number;
}

function monthlyRows(halfHours: SolarHalfHour[]): MonthRow[] {
  const byMonth = new Map<string, MonthRow>();
  for (const hh of halfHours) {
    const { yearMonth } = londonBucket(hh.startMs);
    let row = byMonth.get(yearMonth);
    if (!row) {
      row = { yearMonth, pv: 0, load: 0, imp: 0, exp: 0, chg: 0, dis: 0, halfHours: 0, samples: 0 };
      byMonth.set(yearMonth, row);
    }
    row.pv += hh.pvKwh;
    row.load += hh.loadKwh;
    row.imp += hh.importKwh;
    row.exp += hh.exportKwh;
    row.chg += hh.battChargeKwh;
    row.dis += hh.battDischargeKwh;
    row.halfHours += 1;
    row.samples += hh.samples;
  }
  return [...byMonth.values()].sort((a, b) => a.yearMonth.localeCompare(b.yearMonth));
}

function kwh(x: number): string {
  return x.toLocaleString("en-GB", { maximumFractionDigits: 0 });
}

function printStationTable(rows: MonthRow[]): void {
  // "Imp/Load" over 100% means the battery grid-charges (e.g. overnight
  // cheap-rate) — the site imports more than it consumes at the time.
  const cols = ["Month", "PV kWh", "Load kWh", "Import", "Export", "Batt chg", "Batt dis", "Imp/Load", "Cover"];
  const widths = [8, 8, 9, 8, 8, 9, 9, 9, 6];
  console.log(cols.map((c, i) => padLeft(c, widths[i]!)).join("  "));
  for (const r of rows) {
    const impShare = r.load > 0 ? r.imp / r.load : 0;
    const cover = r.halfHours > 0 ? r.samples / (r.halfHours * SAMPLES_PER_HALF_HOUR) : 0;
    const cells = [
      r.yearMonth,
      kwh(r.pv),
      kwh(r.load),
      kwh(r.imp),
      kwh(r.exp),
      kwh(r.chg),
      kwh(r.dis),
      pct(impShare),
      pct(Math.min(cover, 1)),
    ];
    console.log(cells.map((c, i) => (i === 0 ? pad(c, widths[0]!) : padLeft(c, widths[i]!))).join("  "));
  }
}

// -------------------------------------------------------- Octopus crosscheck

interface MapEntry {
  stationMatch: string;
  keyEnvVar: string;
  accountNumber: string;
}

/** "Old Dairy=MIL_OCTO_API_KEY:A-E7F684FA,…" → entries. */
function parseOctopusMap(raw: string | undefined): MapEntry[] {
  if (!raw) return [];
  return raw.split(",").map((part) => {
    const eq = part.indexOf("=");
    const colon = part.indexOf(":", eq);
    if (eq === -1 || colon === -1) {
      console.error(`Bad SOLIS_OCTOPUS_MAP entry "${part}" — want "name=KEY_ENV_VAR:A-XXXXXXXX"`);
      process.exit(1);
    }
    return {
      stationMatch: part.slice(0, eq).trim().toLowerCase(),
      keyEnvVar: part.slice(eq + 1, colon).trim(),
      accountNumber: part.slice(colon + 1).trim(),
    };
  });
}

interface SeriesComparison {
  label: string;
  joined: number;
  meterTotal: number;
  solisTotal: number;
  meanAbsDiff: number;
}

function compareSeries(
  label: string,
  meter: ConsumptionReading[],
  halfHours: SolarHalfHour[],
  field: "importKwh" | "exportKwh",
): SeriesComparison {
  const solisByStart = new Map<number, SolarHalfHour>();
  for (const hh of halfHours) {
    // Only trust fully-sampled intervals for the comparison.
    if (hh.samples >= SAMPLES_PER_HALF_HOUR - 1) solisByStart.set(hh.startMs, hh);
  }
  let joined = 0;
  let meterTotal = 0;
  let solisTotal = 0;
  let absDiff = 0;
  for (const r of meter) {
    const hh = solisByStart.get(r.startMs);
    if (!hh) continue;
    joined += 1;
    meterTotal += r.kwh;
    solisTotal += hh[field];
    absDiff += Math.abs(r.kwh - hh[field]);
  }
  return { label, joined, meterTotal, solisTotal, meanAbsDiff: joined > 0 ? absDiff / joined : 0 };
}

function printComparison(c: SeriesComparison): void {
  if (c.joined === 0) {
    console.log(`  ${c.label}: no overlapping half-hours to compare`);
    return;
  }
  const diffPct = c.meterTotal > 0 ? (c.solisTotal - c.meterTotal) / c.meterTotal : 0;
  console.log(
    `  ${c.label}: ${c.joined} half-hours — meter ${kwh(c.meterTotal)} kWh vs inverter ${kwh(c.solisTotal)} kWh ` +
      `(${diffPct >= 0 ? "+" : ""}${(diffPct * 100).toFixed(1)}%), mean |Δ| ${c.meanAbsDiff.toFixed(3)} kWh/hh`,
  );
}

async function crossCheck(
  entry: MapEntry,
  station: SolisStation,
  halfHours: SolarHalfHour[],
): Promise<void> {
  const apiKey = process.env[entry.keyEnvVar];
  if (!apiKey) {
    console.log(`  (skipped: env var ${entry.keyEnvVar} not set)`);
    return;
  }
  const octo = new OctopusClient({ apiKey, cacheDir: process.env.CACHE_DIR ?? ".cache" });
  const account = await octo.account(entry.accountNumber);
  const points: ElectricityMeterPoint[] = account.properties.flatMap(
    (p) => p.electricity_meter_points ?? [],
  );
  if (halfHours.length === 0) return;
  const fromIso = new Date(halfHours[0]!.startMs).toISOString();
  const toIso = new Date(halfHours[halfHours.length - 1]!.startMs + 1_800_000).toISOString();

  for (const mp of points) {
    const serial = mp.meters?.at(-1)?.serial_number;
    if (!serial) continue;
    const readings = await octo.electricityConsumption(mp.mpan, serial, fromIso, toIso);
    if (readings.length === 0) continue;
    const label = mp.is_export ? `export MPAN ${mp.mpan}` : `import MPAN ${mp.mpan}`;
    printComparison(compareSeries(label, readings, halfHours, mp.is_export ? "exportKwh" : "importKwh"));
  }
}

// --------------------------------------------------------------------- main

async function main(): Promise<void> {
  loadDotEnv();
  const solis = new SolisClient({
    apiId: required("SOLIS_API_ID"),
    apiSecret: required("SOLIS_API_SECRET"),
    baseUrl: process.env.SOLIS_API_URL,
    cacheDir: process.env.CACHE_DIR ?? ".cache",
    verbose: process.env.VERBOSE === "1",
  });
  const octopusMap = parseOctopusMap(process.env.SOLIS_OCTOPUS_MAP);

  const stations = await solis.listStations();
  console.log(`SolisCloud: ${stations.length} station(s) visible\n`);

  // Deliberately NOT PERIOD_FROM/PERIOD_TO: those pin the tariff-comparison
  // window and would silently truncate the solar series. Default is each
  // station's whole lifetime up to yesterday.
  const yesterdayMs = Date.now() - DAY_MS;
  const periodFromMs = process.env.SOLAR_FROM ? Date.parse(process.env.SOLAR_FROM) : undefined;
  const periodToMs = process.env.SOLAR_TO ? Date.parse(process.env.SOLAR_TO) : yesterdayMs;

  for (const station of stations) {
    const fromMs = Math.max(periodFromMs ?? station.createdMs, station.createdMs);
    const toMs = Math.min(periodToMs, yesterdayMs);
    const days = dateKeysBetween(fromMs, toMs);
    console.log(
      `── ${station.name} ─ ${station.capacityKwp} kWp, ${days.length} day(s) ` +
        `${days[0] ?? "?"} → ${days.at(-1) ?? "?"}`,
    );

    const halfHours: SolarHalfHour[] = [];
    let fetched = 0;
    let empty = 0;
    for (const day of days) {
      const samples = await solis.stationDay(station.id, day);
      if (samples.length === 0) empty += 1;
      halfHours.push(...aggregateHalfHourly(samples));
      fetched += 1;
      if (fetched % 50 === 0) process.stderr.write(`  …${fetched}/${days.length} days\n`);
    }
    if (empty > 0) console.log(`  ⚠ ${empty} day(s) returned no samples`);

    printStationTable(monthlyRows(halfHours));
    const load = totalKwh(halfHours, "loadKwh");
    const pv = totalKwh(halfHours, "pvKwh");
    const imp = totalKwh(halfHours, "importKwh");
    console.log(
      `  Total: load ${kwh(load)} kWh, PV ${kwh(pv)} kWh, ` +
        `import ${kwh(imp)} kWh (${pct(load > 0 ? imp / load : 0)} of load)`,
    );

    const entry = octopusMap.find((e) => station.name.toLowerCase().includes(e.stationMatch));
    if (entry) {
      console.log(`  Cross-check vs Octopus ${entry.accountNumber}:`);
      await crossCheck(entry, station, halfHours);
    }
    console.log();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
