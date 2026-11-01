# Solar disaggregation results — November 2026

First full run of `pnpm run solar` (2026-11-01), pulling 5-minute
PV/load/battery/grid data from SolisCloud for all three Solis stations and
cross-checking the inverter's grid flows against the Octopus smart meters.
Regenerate any time — past days are cached in `.cache/`, so re-runs take
seconds and only fetch new days.

## Validation: the inverter data is trustworthy

Half-hour-by-half-hour join against smart-meter readings over the full
history. Totals AND per-interval error both close, which rules out sign-
convention and timezone mistakes (a misalignment would blow up the
per-half-hour error even where totals matched):

| Site | Series | Half-hours | Meter vs inverter | Mean \|Δ\| per hh |
|---|---|---|---|---|
| Old Dairy | import | 16,609 | 8,126 vs 8,058 kWh (−0.8%) | 0.17 kWh |
| Old Dairy | export | 14,140 | 6,438 vs 6,499 kWh (+0.9%) | 0.20 kWh |
| Stone Barn | import | 6,956 | 2,296 vs 2,297 kWh (+0.0%) | 0.04 kWh |
| Campsite | import | 6,712 | 4,846 vs 4,739 kWh (−2.2%) | 0.07 kWh |

Also confirmed from the data itself:

- Barn/Campsite arrays start producing **2026-06-05 / 2026-06-10** — matches
  the owner's June recollection.
- Old Dairy ran PV + battery from **2025-11-17** (its battery was there from
  the start, not a Sept 2026 addition).
- The old Solarman 12-panel array was rewired through the Campsite inverter
  when the batteries went in: Campsite peak PV never exceeds ~6.7 kW before
  11 Sept, then hits 8.9 kW on 14 Sept despite weakening sun.

## Per-site monthly flows (kWh)

"Imp/Load" over 100% means the battery grid-charges (cheap overnight rate) —
the site imports more than it consumes at the time. "Cover" is 5-minute
sample coverage.

### RGF The Old Dairy — 10.12 kWp, 349 days (2025-11-17 → 2026-10-31)

| Month | PV | Load | Import | Export | Batt chg | Batt dis | Imp/Load |
|---|---|---|---|---|---|---|---|
| 2025-11 | 91 | 427 | 392 | 4 | 168 | 143 | 91.6% |
| 2025-12 | 137 | 1,310 | 1,277 | 1 | 452 | 428 | 97.5% |
| 2026-01 | 176 | 1,003 | 949 | 15 | 442 | 410 | 94.6% |
| 2026-02 | 247 | 667 | 568 | 59 | 336 | 310 | 85.2% |
| 2026-03 | 650 | 1,070 | 869 | 338 | 416 | 391 | 81.2% |
| 2026-04 | 1,067 | 835 | 640 | 740 | 277 | 235 | 76.7% |
| 2026-05 | 1,251 | 889 | 708 | 934 | 273 | 242 | 79.6% |
| 2026-06 | 1,233 | 629 | 484 | 975 | 176 | 157 | 77.0% |
| 2026-07 | 1,535 | 419 | 461 | 1,438 | 332 | 319 | 110.2% |
| 2026-08 | 1,133 | 425 | 495 | 1,078 | 390 | 374 | 116.5% |
| 2026-09 | 714 | 452 | 561 | 709 | 385 | 359 | 123.9% |
| 2026-10 | 429 | 631 | 676 | 363 | 405 | 371 | 107.1% |

Total: load 8,757, PV 8,662, import 8,080 (92.3% of load). Coverage 98.6–100%.

From July the IOG strategy is visible: import exceeds load because the
battery charges at 7.6p overnight and the PV exports at 12p flat. Winter is
85–97% grid-dependent — small array, big heat load.

### RGF The Stone Barn — 7.52 kWp, 149 days (2026-06-05 → 2026-10-31)

| Month | PV | Load | Import | Export | Batt chg | Batt dis | Imp/Load |
|---|---|---|---|---|---|---|---|
| 2026-06 | 829 | 581 | 217 | 445 | 0 | 0 | 37.4% |
| 2026-07 | 1,175 | 855 | 363 | 660 | 0 | 0 | 42.5% |
| 2026-08 | 888 | 742 | 376 | 504 | 0 | 0 | 50.6% |
| 2026-09 | 590 | 917 | 517 | 108 | 298 | 264 | 56.4% |
| 2026-10 | 359 | 1,095 | 890 | 81 | 528 | 523 | 81.3% |

Total: load 4,190, PV 3,841, import 2,363 (56.4% of load). Coverage 98.3–99.6%.

The battery arrives on schedule: charge/discharge zero through August, then
ramping Sept/Oct into overnight arbitrage.

### RGF Campsite — 11.28 kWp, 144 days (2026-06-10 → 2026-10-31)

| Month | PV | Load | Import | Export | Batt chg | Batt dis | Imp/Load |
|---|---|---|---|---|---|---|---|
| 2026-06 | 900 | 1,109 | 696 | 482 | 0 | 0 | 62.8% |
| 2026-07 | 1,381 | 1,661 | 1,038 | 765 | 0 | 0 | 62.5% |
| 2026-08 | 1,166 | 1,691 | 1,131 | 595 | 0 | 0 | 66.9% |
| 2026-09 | 840 | 1,647 | 908 | 222 | 326 | 377 | 55.1% |
| 2026-10 | 547 | 1,739 | 1,058 | 20 | 416 | 479 | 60.8% |

Total: load 7,847, PV 4,834, import 4,831 (61.6% of load). Coverage 98.2–99.7%.

**Caveat:** before ~12 Sept 2026 the old Solarman array is behind the meter —
its generation is invisible and load is understated by that amount. June–Aug
PV rows are the new array only; from Sept both arrays are included and the
figures are true whole-site numbers. Pre/post-Sept months are therefore not
comparable. (Tariff backtests on meter import are unaffected either way.)

## What the batteries are actually doing — and the action changes

Checked from the 5-minute data (late Oct 2026):

1. **Stone Barn: the battery schedule moved, the Zappi didn't.** The battery
   now charges from 00:35, inside the Go window — but hourly import shows a
   >5 kW draw still starting at 23:30 (the old IOG window): hour 23 alone
   imported 149 kWh in October at 35.51p. Moving the EV start to 00:30
   shifts ~356 kWh/month into the 9.5p window: **~£93/month**. Then as
   before: retry the Zappi pairing and move back to IOG if the Go Fixed exit
   fee is small. Note the 6 kW inverter vs 9.8 kW median daily peak load —
   stacked loads spill to grid regardless of battery state.

1b. **Old Dairy: raise the overnight charge target.** The battery charges to
   a flat ~91% (29/31 Oct mornings <95%) — a setting, not capacity — and hit
   its 20% floor 7 of 31 evenings, pushing guest usage onto 33p. Target 100%
   ≈ £10–20/month for one setting.

1c. **Campsite baseload: ~2.2 kW around the clock** (~50 kWh/day, roughly
   two-thirds of all consumption, every month incl. 3am). Identifying it
   (immersion? pumps? hookup standby?) beats any tariff move — 500 W shaved
   ≈ £900/yr. Also: the 12p export at Barn/Dairy is Outgoing *Variable*
   (was 15p until 2026-03) — it can move again.

2. **The Campsite battery never grid-charges — start doing so for winter.**
   It only stores midday PV (~11–13 kWh/day in late Oct, SOC peaking at just
   61–71%) and discharges over the 16:00–19:00 peak. That worked while PV was
   plentiful, but on 2026-10-30 peak demand (14.9 kWh) exceeded what the
   battery held and 4.5 kWh was bought at 38.64p. In deep winter PV will be
   a fraction of this, leaving most of the ~21 kWh usable idle. Charging
   overnight at 19.98p to cover the 38.64p peak band is an 18.7p/kWh margin —
   at winter peak-window loads of ~10–15 kWh/day that is roughly **£55–85 a
   month from a scheduler setting** (needs Piet's Solis login to save).
   The 85% SOC cap only matters once this is done — then raise it too.

3. **Old Dairy export: stay on the 12p flat — the Agile Outgoing idea is
   dead.** Priced against the actual metered export profile (6,498 kWh,
   Nov 2025–Oct 2026), Agile Outgoing would have paid **£706 (10.9p/kWh
   weighted) vs £780 at 12p flat — £74/yr worse**. The earlier "~18.7p
   average" was the time-average rate, dominated by evening peaks; the Old
   Dairy exports midday, when Agile Outgoing is cheap. It only flips if
   stage-2 dispatch deliberately holds export back for the evening peak.

4. **Campsite contract renewal (2026-12-01) is better armed.** There is now
   a true half-hourly whole-site load series for quotes, and the battery
   already erases most of the 16:00–19:00 peak band — so a shaped tariff's
   high peak rate matters less than it appears, and flat quotes may win.

## What this unlocks

- A **meter-verified half-hourly demand series** per site — stage 2 (dispatch
  modelling) can backtest against true demand instead of import-as-proxy.
- Battery behaviour (charge/discharge/SOC at 5-minute resolution) to validate
  a dispatch model against, once a few more post-battery months accumulate.
- The Solarman CSV from the survey checklist is now only needed to
  reconstruct pre-Sept Campsite load, if ever.
