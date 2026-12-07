# Handoff: farm multi-site support — stage 1 (data, not dispatch)

**Written 2026-09-30.** Read `CLAUDE.md` first, then the "Motivation" section
of `SPEC-v0.2-risk.md`. Everything in v0.2 is built and green (42 tests,
typecheck clean, HEAD `22121be`). This is a new body of work, not a
continuation of the v0.2 sections.

No personal identifiers are recorded in this file deliberately — account
numbers, MPANs and serials all come back from the API at runtime (see
"Account enumeration" below), and this file is git-tracked. Keys live in
`.env`, which is gitignored and untracked (verified).

---

**Small cleanup while you are in here:** `CLAUDE.md`'s "Known unknowns"
section still says the API client has never touched the real API. That is now
stale — it has been run successfully against a real account, and the endpoint
shapes below are confirmed. Update that section.

## What this is

Brad's parents-in-law run a farm with four Octopus accounts. The existing
tool analyses one meter point for one household. The goal is to answer, per
site, "what should this meter be on?" — and later, "how should the battery
change that answer?"

Four sites, all in **GSP region H** (Southern), not region L which the
existing defaults and notes reference:

| Site | Class | Generation | Battery | Heating | Other load | Tariff |
|---|---|---|---|---|---|---|
| Old Dairy | Domestic | PV, ~20 panels (unconfirmed) | yes, capacity + date unknown | ASHP | holiday let, ~90% booked; guest EV charger (Zappi) | Intelligent Octopus Go, 12M fixed |
| Barn ("Stone Barn") | Domestic | PV, 18 panels | 628 Ah ≈ 32 kWh | ASHP | the farm's own EV (Zappi) | 12-month fixed |
| Farm + campsite | **Commercial** | PV, 22 + 12 panels | 628 Ah ≈ 32 kWh | ASHP | campsite, seasonal | "Shape Shifter" |
| Farmhouse | Domestic | PV, oldest, on FiT | none | **oil** Aga, always on in winter | holiday let, ~90% booked; lighting, plus an electric cooker in summer when the Aga is off | Flexible Octopus |

628 Ah at 51.2 V nominal (16-cell LiFePO4) = 32.1 kWh, which corroborates the
32 kWh figure recorded independently on the owner's sketch. Treat ~32 kWh
nominal as sound; usable capacity and kW limits are still unknown.

**The four sites are electrically independent.** Separate MPANs, no private
wire. Energy cannot move between them except by export to the grid and
re-import, paying the spread both ways. Do not build any cross-site
optimisation — there is nothing to optimise. Four separate problems.

---

## The premise change — read before touching `src/core/`

`SPEC-v0.2-risk.md` rests on holding *consumption shape* constant while the
rate environment varies, justified by a "creatures of habit" household with no
EV or smart tech. Two of these sites break that premise, but the fix narrows
it rather than abandoning it:

- **Demand** — what the site needs, half-hourly. Measured, and the half you
  cannot synthesise. The pre-battery history is a clean measurement of it.
- **Procurement** — when you buy it. This is the decision variable, jointly
  set by the tariff and the battery.

For a habits household these are the same series, which is why v0.2 could
treat them as one. Going forward: demand held constant, procurement varying.
The label "assumes no behaviour change" becomes "assumes this dispatch
policy", which is a defensible claim because the policy can be written down.

Note for later (stage 2, not now): a dispatch backtest is usually suspect
because it assumes foresight nobody had. That objection is weak here — Agile
publishes next-day half-hourly prices each afternoon, Tracker publishes a day
ahead, and flat/banded tariffs are known indefinitely. A policy that looks one
day forward uses only what a real controller receives.

---

## Import is not demand — the reconstruction identity

**This is the most important thing in this file.** Every site has PV behind
the meter, so the Octopus consumption reading is already net of
self-consumption. It records what was *bought*, not what the site *needed*.

The premise above requires demand held constant. Demand is not what the meter
gives you. It has to be reconstructed:

```
demand = import + generation − export
```

Import and export both come from Octopus. **Generation is the missing term**,
which is why the inverter data below is load-bearing rather than a refinement.
Any analysis that treats the import series as demand will understate it by the
self-consumed solar, and will understate it *most* in summer and at midday —
biasing exactly the hours that time-of-use tariffs price differently.

After a battery is commissioned the identity gains two more terms
(`− batteryCharge + batteryDischarge`), which is a further reason the
pre-battery window is the clean one to work in.

## Key dates

- **2026-01-06** — Old Dairy's Outgoing export agreement begins. Its array was
  therefore generating well before the June date below; treat Old Dairy's PV
  as a separate, earlier install.
- **2026-06-05** (owner's recollection, *unconfirmed*) — new PV commissioned on
  the two Solis sets. Import history before this reflects a site without that
  generation.
- **2026-09-12** — both new 32 kWh batteries commissioned. Everything before
  this is clean pre-battery history: of Old Dairy's 729 days, only ~18 are
  contaminated.

Consequence worth stating: there is currently **too little post-battery data to
validate a dispatch model** against what the batteries actually did. Build the
model, but treat that validation as available in a few months, not now.

## Data sources per site

| Site | Meter data | Generation data | EV |
|---|---|---|---|
| Old Dairy | Octopus (import + export) | **Solis** | Zappi, guest use |
| Barn | needs FiL's key | Solis, realtime actuals | Zappi, farm EV |
| Farm + campsite | needs FiL's key | Solis (new 22) + Solarman (old 12) | — |
| Farmhouse | needs FiL's key | **none — paper FiT statements only** | — |

Solis covers all three non-farmhouse arrays — Old Dairy, Barn and Farm — with
realtime actuals. Their commissioning dates differ: the Barn and Farm sets went
in around 2026-06-05, but the Old Dairy's array was already exporting in
January, so treat per-array dates separately rather than assuming one date.

**The Old Dairy is therefore the only site with all three terms of the
identity** — import and export from Octopus, generation from Solis. It is the
one place demand can be reconstructed exactly instead of bounded below, which
makes it the site to build and validate stage 1 against. Every other site is
missing at least one term.

Solarman's history is badly gappy for wifi reasons, though sound going
forward. Plan for holes in the campsite's generation series and carry the same
coverage honesty the existing code applies to unpriced readings.

**Recommendation on ingesting generation: start with CSV export, not API
integrations.** Solis, Solarman and myenergi all allow data download, and
three live API clients means three sets of third-party credentials, three
auth schemes and three integration projects. It would also break a property
the README currently advertises — that the only host contacted is
`api.octopus.energy`, with no third parties. A CSV ingest path keeps that
intact and gets the generation term into the model far sooner. Revisit live
APIs only once the analysis is proven useful.

## Verified against the live API — do NOT re-derive

All confirmed 2026-09-20/21 with a working key. Facts, not assumptions:

- **Account enumeration works via GraphQL, not REST.** `GET /v1/accounts/`
  has no list endpoint.
- The account endpoint returns, per property, every electricity and gas meter
  point, each with an `is_export` flag, a full `agreements` history, and a
  **`meters[]` array carrying serial numbers**. Our `ElectricityMeterPoint`
  type in `src/cli/octopus.ts` does not model `meters[]` — it is an incomplete
  subset of what the API actually returns.
- **Old Dairy** (the only site we currently have a working key for) has two
  MPANs on one property, import and export.
  - Import: **34,947 half-hourly readings over 729 days.** A clean two years.
  - Export: **12,240 readings**, consistent with its Outgoing agreement
    beginning 2026-01-06.
  - Export tariff is a **flat 12p/kWh inc VAT** (Outgoing Variable) from
    2026-03-01. Trivial to price.
  - The meter was exchanged. The old serial returns `count=0`; all history
    sits on the current serial. No stitching needed *for this site*, but the
    multi-serial case is real and must be handled.

---

### Consumption, all four sites (pulled 2026-09-30)

| Site | Span | Annual | Note |
|---|---|---|---|
| Old Dairy | 729 days | 7.7 MWh | plus 6,101 kWh **exported** in 9 months |
| Stone Barn | **10 months only**, from Dec 2025 | 7.4 MWh | too short for a 2-year comparison |
| Rough Grounds Farm | 729 days | 23.7 MWh | 3× any other site — the biggest prize |
| Farmhouse | 22 months | 2.4 MWh | tiny, as oil heating implies |

Only the Old Dairy has an export MPAN. The Barn and the Farm both have new PV
and a 32 kWh battery and **no export registration on their Octopus account**.
The farmhouse has none either, and the reason there is known: a **DNO
application is pending**. Whether the Barn and Farm are in the same queue is
not yet established, and it decides what to do about it — chase the DNO or the
installer, versus register for Outgoing. Either way the meter shows real
generation leaving unpaid; the Old Dairy's 6,101 kWh at 12p over nine months is
the benchmark for what that is worth. Raise it before modelling anything; it
may dwarf the tariff question entirely.

**The June PV date is confirmed from the meter data**, not just recollection.
Rough Grounds Farm runs 2,500–2,900 kWh/month through spring 2026, then drops
to 1,391 / 1,160 / 1,150 / 853 from June. That is generation arriving, not
demand falling — the clearest illustration of why the import series cannot be
read as demand. Note the corollary: any model fitted across that boundary
without the generation term will see a phantom 50% efficiency gain.

### Battery specification (partial)

Confirmed from the Solis portal: **628 Ah**, max discharge current **280 A**,
voltage limit **46.4 V**. That last figure is a discharge cutoff, not a nominal
— 16 LiFePO4 cells × 2.9 V — which independently confirms a 51.2 V nominal
bank and therefore 628 × 51.2 = **32.1 kWh nominal**, matching the owner's
sketch. Three-way corroboration; treat the capacity as sound.

Max discharge is then ~14.3 kW at nominal, ~13.0 kW at the cutoff. **Do not
model that as the limit.** It is the cells' own ceiling; a hybrid Solis
inverter is typically rated 5–10 kW AC and will bind first. Modelling 14 kW
when the true limit is 6 kW overstates how much arbitrage fits in an overnight
window. Still needed: the **inverter model number** (its AC rating is the real
constraint), **max charge current**, and the **depth-of-discharge setting**
(32.1 kWh nominal is likely ~29 kWh usable). Assume ~90% round-trip efficiency
until specified, and label it as an assumption.

## API quirks that will cost you a session if you rediscover them

1. **`period_from` is effectively mandatory on the consumption endpoint.**
   Omit it and you silently get only a recent window (~5 days, 339 readings)
   with `count` reflecting that window, not the full history. Passing
   `period_from=2023-01-01` returned 34,947. This looks exactly like "the
   meter has almost no data" and is not. The existing code already passes
   `period_from`; do not remove it.
2. **`order_by=period` does not reliably surface the true earliest reading.**
   Bracket the range with an explicit `period_from` instead.
3. **A meter point can carry several serials** after an exchange. Query each
   and keep the ones returning data; do not assume the first is correct.
4. **Business tariffs ARE published.** `BUS-12M-FIXED-SHAPE-SHIFTER-25-11-24`
   (the commercial site's "Shape Shifter") returns **1,248 half-hourly rate
   rows** from the ordinary `/v1/products/` endpoint despite `is_business=true`.
   Do not assume a business product is unfetchable — try it. The commercial
   site is both the largest consumer and fully priceable.
5. **Intelligent Octopus Go publishes a standing charge but no unit rates.**
   Both `IOG-SMB-FIX-12M-25-08-29` and `IOG-SMB-FIX-12M-26-09-02` return
   `count=0` from `standard-unit-rates` in region H, while the standing-charge
   endpoint returns normally (49.40712p/day) and the predecessor product
   `INTELLI-FIX-12M-25-08-29` returns 780 half-hourly rows. This is a real gap
   in the published data, not a bug in the client and not a wrong product
   code. Consequence: Old Dairy's "Actual" baseline will be unpriced from
   2026-08-27 onward. Expect the existing `⚠ unpriced readings` warning and
   treat it as correct behaviour. It also means **IOG cannot be priced
   forward**, which matters because it is the tariff that site is on now.
6. **`GET /v1/accounts/` is a useful auth oracle.** `401 Invalid API key` for
   a bad key, `403 You do not have permission` for a *valid* one. 403 is the
   success signal.
7. Auth is HTTP Basic with the key as username and an **empty password**.
8. Dual-rate (`E-2R`) tariffs remain unsupported and throw at
   `src/cli/octopus.ts:177`. None encountered across these sites so far.

### Account enumeration recipe (verified)

```
POST https://api.octopus.energy/v1/graphql/
  {"query":"mutation($k:String!){obtainKrakenToken(input:{APIKey:$k}){token}}",
   "variables":{"k":"<sk_live_...>"}}
→ data.obtainKrakenToken.token

POST https://api.octopus.energy/v1/graphql/
  Authorization: <token>          ← the bare token, no "Bearer " prefix
  {"query":"{viewer{accounts{number brand status}}}"}
→ data.viewer.accounts[].number
```

---

## Scope of stage 1

Deliberately data plumbing. **No battery modelling** — the specs needed for it
do not exist yet (see gaps). Build the pipeline that stage 2 will sit on.

1. **Extend the account types** in `src/cli/octopus.ts` to model `meters[]`
   (`serial_number`, `registers[]`) on both electricity and gas meter points.
2. **Add a GraphQL client** for account enumeration. Node-only, so it belongs
   in `src/cli/`. Keep `src/core/` pure and browser-safe — that constraint is
   still live (`CLAUDE.md`).
3. **Make the account drive the run.** Today `src/cli/index.ts:492` requires
   `ELEC_MPAN`/`ELEC_SERIAL` from env and line 578 fetches every meter point
   only to discard all but the named one. Invert that: enumerate accounts,
   then properties, then meter points, and analyse each in turn. Keep the
   explicit-MPAN path working for Brad's own flat.
4. **Export support.** Export MPANs use the same consumption endpoint, with
   `consumption` meaning export kWh. Price them from the agreement's export
   tariff code.

   **Design decision, flagged because getting it wrong is silent:** model
   export as its own series with its own revenue figure. Do *not* represent it
   as negative consumption fed through the existing simulate path.
   `src/core/simulate.ts`, the §2 distribution stats and the §3 stress replay
   all assume non-negative kWh; negative values would produce plausible-looking
   nonsense in the peak-window share and the standout-day stats rather than an
   error. A site's headline becomes import cost minus export revenue, with
   both shown.

   Check whether export MPANs carry a standing charge — assume nothing.
5. **Leave room for the generation term.** Do not build the generation ingest
   in this stage, but shape the per-site result so `demand = import +
   generation − export` can be computed once a generation series exists,
   rather than having import stand in for demand in a way that later has to be
   unpicked. A site with no generation series should be explicitly marked as
   "import only, demand not reconstructed" instead of silently reporting
   import as though it were demand.
6. **Report per site**, not blended. Four independent answers.

### Out of scope for this stage

- Battery dispatch modelling. Stage 2, and it is blocked on specs.
- Any cross-site optimisation. Physically impossible here.
- Forecasting, and parametric or Monte-Carlo shock models — still excluded
  for the reasons in `SPEC-v0.2-risk.md`.
*(An earlier draft of this file said the commercial site could not be priced
because business rates are not published. **That was wrong** — see the
corrected note under "Verified against the live API". Shape Shifter is fully
fetchable and the commercial site is in scope.)*

---

## Open gaps

**Nothing now blocks a first run.** Both API keys work, all four accounts
enumerate, and every MPAN and serial comes back from the API. The Old Dairy has
all three terms of the identity available (Octopus import + export, Solis
generation), so build and validate against it first.

**Blocking a decision, not the code — raise with the owner:**
Only the Old Dairy is paid for its export. The farmhouse is awaiting DNO
approval; whether the Barn and Farm sit in the same queue or were never
registered is unknown, and it decides whether the action is to chase the DNO
and installer or to sign up for Outgoing. The Old Dairy earned ~£730 in nine
months on a smaller array than the Farm's, so the sum is not trivial and is
entirely independent of any modelling done here.

**Blocking stage 2 (dispatch):**
- **Solis inverter model number** — its AC rating is what actually caps
  charge/discharge, not the 280 A cell limit. See the battery section above.
- Max **charge** current (only discharge has been supplied).
- Depth-of-discharge setting. 32.1 kWh nominal is likely ~29 kWh usable.
- Old Dairy's battery: capacity and commissioning date both unknown. The
  12 Sept date covers the two new batteries; Old Dairy's is a separate,
  probably older install.

**Refines the model:**
- Confirm the 2026-06-05 PV commissioning date — it is a recollection, and it
  does not fit Old Dairy, whose export began in January.
- Zappi session data via myenergi. Old Dairy is a holiday let with a guest
  charger billed after the fact, so part of its history is pass-through load
  belonging to guests rather than site demand. Session-level data lets it be
  netted out.
- Farmhouse FiT: **proceed on the assumption** that 76p/kWh is the generation
  rate and export is deemed at 50%, and label every figure that rests on it as
  assumed. The owner is on site in mid-October 2026 and will confirm from the
  paperwork then. It is genuinely unverified — an earlier draft of this file
  treated the missing export MPAN as weak corroboration for deemed export, but
  that meter is absent because a **DNO application is pending**, which fits the
  evidence just as well. It was never corroboration. Do not let it creep back
  in as one.
- What the farmhouse DNO application covers. If it is new generation or storage
  rather than the old array, the two systems must stay distinguishable: FiT
  generation payments cannot be claimed on new panels, and if metered export
  ever displaces the deemed 50% on the old array that could be a large loss.
  Worth establishing before the approval completes.
- Commercial contract: unit rate, standing charge, end date.
- Panel counts and wattage; Old Dairy's count is a guess.
- Campsite season profile. Old Dairy and Farmhouse are ~90% booked, so their
  occupancy is high and stable enough not to be a major swing factor — the
  stability premise survives in aggregate even though demand is guest-driven
  rather than habitual.
- **TODO — site temperature series (open data).** Add an open-source
  historical temperature source and join it to the load series, so winter load
  can be explained by weather instead of guessed at. First question it answers:
  why Campsite overnight import (00:00–07:00) rose from ~12 to ~26 kWh/night
  between Oct and Nov 2026, with night-to-night swings of 8–52 kWh that look
  thermostat-driven. Candidate: Open-Meteo historical API (free, no key).
  Constraints: it sends a location to a third party, which the README
  currently says never happens (only `api.octopus.energy` is contacted), so use
  town-level coordinates, not the property's, and keep it opt-in; fetch in
  `src/cli/`, keep the degree-day maths in `src/core/` (pure, epoch-ms).
  Added 2026-12-07.
- **IDEA — booking calendar integration.** Join the holiday-let and campsite
  bookings (occupancy, pitch type, hook-up pitches, check-in/out times) to the
  load series. The Campsite overnight analysis (SOLAR-RESULTS-2026-11.md,
  "Campsite winter update") reads as guest heaters on hook-ups, with step-ups
  at about 17:00 and step-downs at 10:00–11:00; a calendar would confirm or
  refute that by night and give kWh and cost per occupied pitch. It would also
  supply the "campsite season profile" in the list above. Start with a CSV or
  iCal export from whichever booking system the farm uses (find out which);
  consistent with the CSV-first approach for generation data, and it keeps
  guest personal data out: import only dates, unit type and pitch counts.
  Added 2026-12-07.
- **IDEA — dashboard for the family.** Once temperature and bookings are in,
  one page per site telling the story of the day, week and month: what was
  used and why (heating nights, guest arrivals, battery empty by 18:00),
  what it cost against the previous month, and one suggested action. The
  `src/core/` functions are browser-compatible by design, so this can run
  client-side with the API key never leaving the browser; the Solis and
  booking feeds would need the same treatment or a local-only export step.
  Added 2026-12-07.

---

## Two site-specific findings worth carrying forward

**The farmhouse has the most valuable daytime kWh on the farm.** Its FiT pays
on generation regardless of use, and deemed export pays for 50% of generation
whether or not it is exported. So self-consumption there displaces import at
the Flexible rate (~26p) and forfeits nothing. At Old Dairy, self-consumption
forfeits 12p of Outgoing revenue, so it nets roughly (import − 12p). That
makes the farmhouse the best place on the site to put daytime load — subject
to it being physically possible, and subject to the FiT terms, which can
restrict grid-charged storage on a deemed-export installation. Verify against
the paperwork before recommending anything.

The constraint is headroom. Heating and cooking are oil, so the electric load
is lighting plus a summer cooker, and there is very little of it to soak up
generation. The high per-kWh value applies to a small number of kWh unless
load is added. Note also that this is the one site with no generation data at
all, so any claim about its self-consumption rests on paper statements rather
than a measured series.

**Old Dairy's IOG position is better than it first appears.** Its 23:30–05:30
rate applies to the whole property, not only to a car, so it is cheap
overnight power for the battery irrespective of guest EV use. The blocker is
not the tariff's suitability but that its unit rates are unpublished, so we
cannot price it.

---

## Suggested sequence

1. Types + GraphQL enumeration + account-driven run. Validate on Old Dairy.
2. Export fetch and pricing, with the separate-series decision above.
3. Run Old Dairy end to end; sanity-check the import total against a real bill
   before trusting anything, per the existing `CLAUDE.md` guidance.
4. Only then add the other three sites, once a working key exists.
5. Stage 2 (dispatch) after the specs arrive. Do not start it early on assumed
   battery parameters.
