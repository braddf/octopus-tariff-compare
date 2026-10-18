# Farm multi-site results — run 2026-10-18

Stage 1 (`pnpm run sites`) run against both keys, window 2024-10-18 → 2026-10-18,
as-at pinned 2026-10-18. All sites region H. Everything below is the *import*
series — what was bought, not what was needed (no generation term yet), so
post-June-2026 months understate demand at the three PV-upgraded sites.

## Site-by-site

### Old Dairy — verdict: stay on IOG, look at the export side
- 12,171 kWh imported over 729 days; **overnight share 52.5%** — the IOG window
  is being used well.
- Actual is unpriceable from late Aug 2026 (IOG publishes no unit rates), but
  the priced months are decisive: since Dec 2025 the actual bill beats every
  candidate by a wide margin (Jun £39 vs £100–111; Aug £28 vs £115–122).
  Nothing in the comparison set comes close. **Do not switch the import side.**
- Export: 6,406 kWh over 284 days at flat 12p = **£770.91**, no standing charge
  on the export MPAN. **Agile Outgoing averaged ~18.7p/kWh** on a sample day
  (region H) — on this volume that's roughly £400/yr more than flat 12p, and a
  battery can push export into the ~25–29p evening peak. Ask Octopus whether
  Agile Outgoing can pair with IOG before anything else.

### Stone Barn — verdict: tariff already changed; behaviour is the whole game
- REST account endpoint 500s (persistently); GraphQL works. The account shows a
  **second MPAN with no meters and no agreements** — consistent with an export
  registration in progress, and probably why the REST endpoint chokes.
- Agreement history: 12M Fixed (Dec 2025) → **Intelligent Octopus Go for 10
  days** (21 Sep) → **Octopus Go Fixed 12M from 1 Oct 2026** (to Oct 2027).
  Find out why IOG was abandoned — if it was a compatibility hiccup, IOG's
  whole-property window is 6h vs Go's 5h and typically a lower rate.
- Go Fixed region H: **9.5p 00:30–05:30, 35.51p otherwise**, SC 47.47p/day.
- 306 days of data, 6,709 kWh (21.9/day; ~30/day in October). Go-window share
  since the switch: **42.9%** (winter baseline was 20%). At 42.9% the blended
  rate is ~24.4p — barely beating Flexible. At 80%+ (battery force-charging in
  the window and carrying the day) it is ~14p. **The 35.51p day rate punishes
  an idle battery**; this tariff only wins if the Solis is set to charge
  00:30–05:30 and discharge through the day, with the EV also in-window.
- Backtest context (11 months, annual totals refused by the coverage guard):
  Agile beat their old fixed by £15–50/month in winter; from June (PV) onward
  actuals beat everything. Post-battery September: actual £93 vs candidates
  £141–160.

### Rough Grounds Farm, commercial — verdict: priced and fine; revisit at contract end
- 37,501 kWh over 728 days — the biggest meter. Peak share 11.1%, overnight 33.7%.
- Shape Shifter actual: £9,289.76 (**22.59p effective incl standing**), beating
  Flexible (+£843) and 12M Fixed (+£369). Agile backtests £975 cheaper over two
  years — but this is a commercial meter: domestic Agile isn't switchable;
  treat that as a signal to get a business Agile/flexible quote **when the
  Shape Shifter contract ends** (end date still unknown — on the checklist).
- No export MPAN at all, with 34 panels behind the meter. The Old Dairy's
  smaller array earned £771 in 9 months. Registration here is plausibly worth
  **~£1,000+/yr** — the single most valuable open item on the farm.

### Farmhouse — verdict: don't switch; it's a FiT/DNO question
- 3,692 kWh over 677 days (5.5/day) — oil heating, tiny electric load.
- Actual £1,219.18; the whole candidate field lands within −£1 to +£66 of it.
  **No tariff switch is worth the effort at this volume.**
- The value here is the FiT paperwork (assumed 76p generation + deemed 50%
  export — unverified) and what the pending DNO application covers. Deemed
  export means self-consumption forfeits nothing, so this stays the best home
  for daytime load the farm can physically move there.

## Cross-site priorities, in value order
1. **Export registrations** (Farm absent; Barn apparently mid-registration —
   confirm; Farmhouse DNO pending). Worth more than any tariff switch.
2. **Battery scheduling to match the cheap windows** (Barn Go window share
   42.9% → target 80%+; same logic at Old Dairy, already mostly happening).
3. **Export tariff upgrade at Old Dairy** (12p flat vs ~18.7p Agile Outgoing
   average; battery-timed evening export pays ~25–29p).
4. Tariff switching proper — largely already done by the in-laws themselves;
   the farm's commercial contract is the one to revisit, at its end date.

## Caveats
- Import ≠ demand everywhere (PV behind every meter); the backtests price the
  bought series, and post-June months are not comparable to pre-June months.
- Battery dispatch modelling (stage 2) is still blocked on inverter AC rating,
  max charge current, DoD, and the Old Dairy battery's spec — see
  FARM-SURVEY-CHECKLIST.md.
- Agile figures use this household's actual half-hours; a battery changes the
  procurement shape, which is the stage-2 question.
