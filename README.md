# octopus-tariff-compare

Backtest your own Octopus Energy smart-meter consumption against alternative
Octopus tariffs (Agile, Tracker, Flexible, fixed deals) over the last 1–2
years, using the public Octopus API.

**Local-only by design.** Your API keys live in a `.env` file on your machine
and are sent only to the APIs they belong to: `api.octopus.energy`, plus
`soliscloud.com` if you opt into the solar disaggregation run. No backend, no
telemetry, no other third parties. Read the source — it's small on purpose.

## Quick start

```bash
pnpm install
cp .env.example .env   # fill in the values below
pnpm run compare
```

### What to put in `.env`

From your Octopus dashboard → **Personal details → API access**
(https://octopus.energy/dashboard/new/accounts/personal-details/api-access):

| Var | What it is |
|---|---|
| `OCTOPUS_API_KEY` | starts `sk_live_` |
| `ELEC_MPAN` | 13-digit electricity meter point number |
| `ELEC_SERIAL` | electricity meter serial |
| `POSTCODE` | used once to look up your GSP region (or set `REGION=` directly) |
| `ACCOUNT_NUMBER` | optional, `A-XXXXXXXX` — enables the "Actual" baseline (see below) |
| `GAS_MPRN`, `GAS_SERIAL` | optional — omit to skip gas |

Everything else has sensible defaults; see `.env.example` for the optional
knobs (analysis window, tariff set, validation product, gas units).

## What it does

1. Pulls your half-hourly electricity (and gas) consumption.
2. Pulls the full unit-rate and standing-charge **history** for each candidate
   tariff in your region — including retired product generations, stitched
   together so "Agile" is continuous across relaunches.
3. Prices your actual consumption on each tariff: totals, effective p/kWh,
   standing charges broken out, and a per-month breakdown so you can see
   seasonal and regime effects rather than one blended number.
4. Prints your **peak-window share** (16:00–19:00 local) — the single number
   that mostly determines whether time-of-use tariffs suit you. A perfectly
   flat load would be 12.5%.
5. Runs an Agile **load-shift sensitivity**: what if you moved 10% / 25% / 50%
   of your 4–7pm usage into each day's cheapest four hours?
6. With `ACCOUNT_NUMBER` set, reconstructs the tariff you were **actually** on
   from your account's agreement history — each agreement's rates clipped to
   the dates it was live, stitched across switches — and uses it as the
   comparison baseline ("Actual", the `vs baseline` column). Its total should
   match your real bills within ~2%; if it doesn't, distrust everything else
   and check region/units. Dual-rate (Economy 7) agreements aren't supported
   and are skipped with a warning. `CURRENT_ELEC_PRODUCT` remains as a
   simpler manual validation knob.

All API responses are cached in `.cache/` — delete it to refresh.

## Reading the results honestly

- **Flat-vs-flat comparisons (Flexible, Tracker, fixed) are clean.** If you've
  only ever been on flat tariffs, your historical consumption is an unbiased
  input and the comparison is just arithmetic.
- **The naive Agile number is a floor, not a forecast.** It assumes you change
  nothing. The shift sensitivities bound the upside; if Agile only wins under
  aggressive shifting you wouldn't actually do, that's your answer.
- **Past ≠ future.** Wholesale conditions change; the monthly table exists so
  you can see whether a tariff's advantage is consistent or driven by a few
  unusual months.
- **Check availability before acting.** Some tariffs you can backtest (e.g.
  Tracker at various points) haven't always been open to new sign-ups.
- **Gas units matter.** SMETS2 meters report m³, SMETS1 report kWh. The tool
  sanity-checks average daily usage and warns if it looks implausible, but
  cross-check one month against a real bill.
- **`⚠ unpriced readings` warnings mean a rate-history gap** — usually the
  product chain in `tariffs.ts` / `ELEC_TARIFFS` doesn't reach far enough back
  for your window. That tariff's total is understated until you add the older
  product code.

## Finding product codes

Product codes look like `AGILE-24-10-01`, `SILVER-24-07-01` (Tracker),
`VAR-22-11-01` (Flexible), `OE-FIX-…` (fixed deals). Browse them all, no auth
needed:

```
https://api.octopus.energy/v1/products/
```

The defaults in `src/cli/tariffs.ts` cover roughly mid-2023 onwards. Codes
that 404 in your region are skipped with a warning rather than failing the
run, so it's safe to experiment via `ELEC_TARIFFS` / `GAS_TARIFFS`.

## Project shape

```
src/core/    pure simulation logic — no I/O, runs in Node or a browser
src/cli/     Octopus API client (with disk cache) + terminal output
test/        vitest unit tests for the core
```

The core/CLI split is deliberate: the same simulation code can back a fully
client-side web version where the API key never leaves the browser.

## Disclaimers

Not affiliated with Octopus Energy. Numbers are estimates for decision
support, not billing-grade; validate against real bills. VAT-inclusive rates
are used throughout.
