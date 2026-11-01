# octopus-tariff-compare

Backtests my Octopus Energy smart-meter consumption against alternative
tariffs (Agile/Tracker/Flexible) using the public Octopus API.

## Architecture (deliberate, keep it)
- `src/core/` — pure functions, zero I/O, epoch-ms timestamps only.
  Must stay browser-compatible: this becomes the shared core of a
  client-side web version where the API key never leaves the browser.
- `src/cli/` — Node-only: fetch, disk cache (.cache/), terminal output.
- Zero runtime dependencies. Node 20+, tsx to run, vitest for tests.

## Commands
- `pnpm run compare` — main run (needs .env, see .env.example)
- `pnpm run solar` — SolisCloud 5-min disaggregation per station (SOLIS_* env)
- `pnpm run typecheck` / `pnpm test`

## Known unknowns (untested against the live API)
- Endpoint shapes are verified against the live API (2026-09); see the
  "Verified against the live API" section of HANDOFF-farm-multisite.md for quirks.
- Default product-code chains in `src/cli/tariffs.ts` are best-effort;
  codes that 404 are skipped with a warning. A `⚠ unpriced readings`
  warning means a chain doesn't cover the analysis window — find older
  codes at https://api.octopus.energy/v1/products/
- Gas: SMETS2 → m³ (needs GAS_UNITS=m3), SMETS1 → kWh. Sanity-check
  against a real bill before trusting gas numbers.

## Conventions
- All joins on epoch ms UTC; Europe/London only for display bucketing
  (months, 16:00–19:00 peak window) via src/core/time.ts.
- Rates are pence inc VAT throughout.