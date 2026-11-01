/**
 * Export the cached SolisCloud 5-minute data as one tidy long-format CSV,
 * for analysis outside this repo (pandas, R, whatever). Run with
 * `pnpm run solar:export` — it reads the same cache `pnpm run solar` fills,
 * so run that first for any new days.
 *
 * Output: exports/solis-5min.csv plus a README describing the columns.
 * Timestamps are epoch ms and ISO-8601 UTC; deriving local (Europe/London)
 * time, and discovering why that matters, is deliberately left to the
 * analyst.
 */

import { createWriteStream, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { londonDateKey } from "../core/time.ts";
import { loadDotEnv, required } from "./shared.ts";
import { SolisClient } from "./solis.ts";

const DAY_MS = 86_400_000;

async function main(): Promise<void> {
  loadDotEnv();
  const solis = new SolisClient({
    apiId: required("SOLIS_API_ID"),
    apiSecret: required("SOLIS_API_SECRET"),
    baseUrl: process.env.SOLIS_API_URL,
    cacheDir: process.env.CACHE_DIR ?? ".cache",
  });

  const outDir = process.env.EXPORT_DIR ?? "exports";
  mkdirSync(outDir, { recursive: true });
  const csvPath = join(outDir, "solis-5min.csv");
  const out = createWriteStream(csvPath);
  out.write(
    "station,timestamp_utc,epoch_ms,pv_w,load_w,batt_charge_w,batt_discharge_w,grid_import_w,grid_export_w,soc_pct\n",
  );

  const stations = await solis.listStations();
  let rows = 0;
  for (const station of stations) {
    const lastKey = londonDateKey(Date.now() - DAY_MS);
    let cursor = station.createdMs;
    let day = londonDateKey(cursor);
    while (day <= lastKey) {
      const samples = await solis.stationDay(station.id, day);
      for (const s of samples) {
        out.write(
          [
            JSON.stringify(station.name),
            new Date(s.epochMs).toISOString(),
            s.epochMs,
            s.pvW,
            s.loadW,
            s.battChargeW,
            s.battDischargeW,
            s.gridImportW,
            s.gridExportW,
            s.socPct ?? "",
          ].join(",") + "\n",
        );
        rows += 1;
      }
      cursor += DAY_MS;
      day = londonDateKey(cursor);
    }
    console.log(`${station.name}: exported up to ${lastKey}`);
  }
  await new Promise<void>((resolve, reject) => {
    out.on("error", reject);
    out.end(resolve);
  });

  writeFileSync(join(outDir, "README.md"), README);
  console.log(`\n${rows} rows → ${csvPath}`);
}

const README = `# Solis 5-minute inverter data

One row per ~5-minute sample per station, straight from the three Solis
hybrid inverters (RGF Campsite, The Stone Barn, The Old Dairy), as fetched
from the SolisCloud API. Grid flows have been validated against the Octopus
smart meters to within ~1–2%.

## Columns

| column | meaning |
|---|---|
| station | site name |
| timestamp_utc | sample instant, ISO-8601, UTC |
| epoch_ms | same instant as Unix milliseconds |
| pv_w | solar generation, watts |
| load_w | site demand, watts (includes backup-port load) |
| batt_charge_w / batt_discharge_w | battery flows, watts (one is always 0) |
| grid_import_w / grid_export_w | grid flows, watts (one is always 0) |
| soc_pct | battery state of charge, % (empty where no battery reports) |

## Things worth knowing (and checking)

- Energy from power: each sample nominally covers 5 minutes, so
  kWh ≈ watts × (5/60) / 1000 — but don't trust the cadence blindly;
  count samples per day first.
- The sites are in the UK. Tariff windows, "evening peak" and daily
  boundaries are **Europe/London wall time**, not UTC — handle the clock
  changes (last Sundays of March and October) and check what they do to
  your daily totals.
- The energy balance \`load ≈ pv + batt_discharge + grid_import −
  batt_charge − grid_export\` should roughly close every interval.
  Where and why doesn't it? (Inverters lose a few % converting.)
- Station histories start on different dates, and the Campsite gained a
  second PV array through its inverter around 2026-09-12 — watch for the
  step change.

## Starter exercises

1. Resample to half-hourly and daily energy; plot each station's month.
2. Average diurnal load profile per station per month — what runs at
   3 am at a campsite?
3. Find each battery's charging schedule from the data alone, and the
   date the Stone Barn's overnight window moved.
4. Estimate each battery's usable capacity and round-trip efficiency
   from charge/discharge/SOC alone.
`;

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
