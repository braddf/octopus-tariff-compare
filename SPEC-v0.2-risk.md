# Spec: risk-aware tariff comparison (v0.2)

Handoff for a Claude Code session. Additions to `src/core/`, all pure
functions, all browser-safe (no I/O) so the future web path stays open. Each is
independently testable and independently useful.

**Build order — do NOT follow the numbering.** §2 (distribution + standout
days) is the cheapest and has zero new assumptions; build and ship it first for
an immediate win. Then §3 (stress replay). Then §1 (month-matched as-at), which
is the heaviest and has the subtle seasonal-fallback logic — it benefits from
having §2's stats already in place to sanity-check against. Test each section
green before starting the next; don't batch.

Read `CLAUDE.md` first. Existing conventions hold: epoch-ms joins, Europe/
London only for display, pence inc VAT, `noUncheckedIndexedAccess` on.

---

## Motivation (keep this in mind while building)

The current output answers "what did each tariff cost?" as a single total.
The user's real question is "should I fix for 12 months?" — a decision under a
two-sided bet on gas markets. A point estimate structurally flatters volatile
tariffs (Agile/Tracker) because it discards the tail risk that is the entire
reason to consider a fix. These three features exist to surface the spread of
outcomes, not to add more precision to the central estimate.

The single most important output is: **central case and stress case, side by
side, with the fixed tariff identical in both.** That gap is the insurance
value, quantified.

**The three features are one axis, not three gadgets.** They differ only in
which rate environment prices the same fixed consumption:

- **Actual history** → rates from when the consumption happened ("what we paid").
- **As-at now** (§1) → most-recent equivalent-month rates ("if it stays like now").
- **Stress** (§3) → a known-bad historical rate window ("if it goes bad again").

Consumption shape is held constant across all three (justified: this household
has no EV/smart tech and stable habits — a "creatures of habit" premise the UI
must state). A fixed tariff is a flat horizontal line across the whole axis;
its value is the vertical distance to where the volatile tariffs land at the
stress end. Descriptive and decision views are the *same screen* with the
environment dial set differently — don't build them as separate things.

Two labels are load-bearing and must appear wherever these numbers show:
"assumes no behaviour change" (real shocks make people economise, so stress
slightly *overstates* exposure — a safe, conservative error) and "assumes
typical weather" (month-matching inherits a real past weather-year, not the
one being decided for).

---

## 1. As-at repricing — month-matched (seasonal analog)

**Why:** Pricing 729 days of consumption on the tariffs that existed *then*
mixes price regimes (pre/post the July-2026 cap change, pre/post the conflict
spike). To compare tariffs *as offered now*, hold consumption fixed and swap
the rate environment.

**All rates are FETCHED, never estimated.** Every number priced here is a real
published Octopus rate from the standard-unit-rates / standing-charges
endpoints — for Agile the half-hourly prices that actually settled, for Tracker
the real daily prices, for flat tariffs the published unit rate. The ONLY
arithmetic is kWh × fetched-pence. Do not reimplement Octopus's Agile
wholesale-plus-formula derivation; that happens their side and lands in the API
as a settled figure we consume. (This matters: a future contributor may think
they need to model Agile forward — they don't, because we price real historical
rate cards, not forecasts.)

**The core correctness rule: never cross seasons.** There are two independent
clocks. Consumption *shape* is anchored to the season (a cold February evening
uses what it uses, whenever you run the tool). The rate *environment* is the
axis we deliberately vary (actual history / as-at-now / stress). The failure
mode of a naive "price the year on the last 30 days' rates" is that it couples
them — run it in July and you price the whole year on summer consumption AND
summer rates, systematically understating winter cost, and understating it
*worst* for the tariffs with the biggest winter peaks (Agile, Tracker). That's
the exact bias we're removing.

**So: month-matched repricing.** Each consumption month is priced using rates
from the *same calendar month*, drawn from the chosen environment's most recent
equivalent-month data. February load → February rates; July load → July rates.
Only the environment varies, never the season.

**Add to `core/simulate.ts`:**

```ts
export interface RepriceOptions {
  /** Reproducibility anchor. Defaults to Date.now(). "As-at now" means
   *  "the most recent equivalent-month rate data available as of this date".
   *  Setting it makes a decision reproducible run-to-run. */
  asAtMs?: number;
  /** The environment's fetched rate history, indexed for month-matching.
   *  Built by the CLI (see wiring) from a fetch over the environment window. */
  rateEnvironment?: MonthMatchedRates;
}
```

`MonthMatchedRates` maps a calendar-month key (1–12) to that month's rate
intervals for this tariff, from the environment window. Pricing a reading:
look up its local calendar month, take that month's rate card, then find the
rate at the reading's local half-hour slot within it. For flat tariffs the
"card" is one rate; for Agile it's the real half-hourly shape for that month.
This preserves time-of-use shape while swapping only the price level+season-
appropriate rates.

**Run-to-run variation is expected and correct.** Running in July vs November
gives slightly different as-at numbers — because November has fresh Oct/Nov
rate data July couldn't see. That's the estimate incorporating new information,
not instability. The naive version *also* varied run-to-run, but for the bad
reason (load season) rather than the good one (new rate data). `asAtMs` pins it
when reproducibility is needed.

### Degradation: weather-proximity fallback, environment held fixed

When a month has no rate data in the chosen environment (new tariff, short
history), fall back **by weather similarity, never by economic regime** — the
environment axis is the thing being compared and must not leak into the
fallback. "Weather regime" = heating-demand similarity: Jan/Dec/Feb cluster,
shoulder months (Apr/Oct) cluster, summer clusters.

Implement a heating-rank distance, NOT `abs(m1 - m2)` (which wrongly calls
Jan↔Dec "11 apart"). Map each month to a heating-demand rank and measure
distance on that ordering.

Fallback hierarchy:
1. Same calendar month, this environment. (ideal, no note)
2. Nearest month by heating-rank *within the same environment*, **if within
   the acceptable band** → substitute with a quiet inline note
   ("Feb priced on Dec rates — nearest cold-month data for this product").
3. Nearest available month is **outside the band** (e.g. Jan → Apr, deep-heating
   → shoulder) → **refuse-and-warn**: don't price that tariff-month; surface
   "insufficient seasonally-comparable rate data" rather than a muddy number.

**Band threshold (Brad's call): refuse-and-warn when the substitution crosses
heating tiers** — e.g. deep-winter (Dec/Jan/Feb) borrowing from shoulder
(Mar/Apr/Oct/Nov) or summer is out-of-band and warns; within-tier (Jan↔Dec) is
fine with a quiet note. Concretely: Jan→Dec quiet-note OK; Jan→Apr warn/refuse.
Do NOT cross into a different *environment* as a fallback — refuse first.

Rationale for refuse-over-substitute: a visible gap prompts the right question
("why can't it price this?"); a muddy number invites false confidence.

**Helper needed in `core/time.ts`:** `heatingRank(month: 1..12): number` (an
ordering by typical heating demand) and a `projectToMonthSlot(readingMs,
targetMonthCard)` that finds the reading's local half-hour slot within a target
month's rate card. Mind DST — test a BST↔GMT case where the local half-hour
maps across the offset change.

**Test:**
- Month-match: a reading in Feb priced against a `rateEnvironment` where Feb and
  Jul carry different flat rates → uses the Feb rate, not Jul.
- Agile shape preserved: two readings, different half-hours, same month → the
  two corresponding half-hourly rates for that month.
- Fallback in-band: env missing Feb but has Dec → prices on Dec, sets the
  quiet-note flag.
- Fallback out-of-band: env has only Apr for a Jan reading → refuse-and-warn
  flag set, month left unpriced (surfaced, not silently zero).

---

## 2. Distribution stats (zero-assumption risk surfacing)

**Why:** cheapest to build, and would already have flagged Jan 2025 as an
outlier rather than burying it in a mean. No modelling, just report what the
existing simulation already contains.

**Add to `core/simulate.ts`:**

```ts
export interface RiskStats {
  worstMonthKey: string;
  worstMonthPence: number;
  /** Worst rolling 3 consecutive calendar months (winter exposure). */
  worstRolling3Key: string;      // "YYYY-MM..YYYY-MM"
  worstRolling3Pence: number;
  /** Population std dev of monthly total cost, pence. */
  monthlyStdDevPence: number;
  /** Time-of-use only; undefined for flat tariffs. */
  p99HalfHourlyRatePence?: number;
  /** kWh bought at a unit rate above the threshold. TOU only. */
  kwhAboveThreshold?: { thresholdPence: number; kwh: number };
}

export function riskStats(
  result: SimulationResult,
  readings: ConsumptionReading[],
  tariff: TariffRates,
  highRateThresholdPence = 40,
): RiskStats
```

- Worst month / rolling-3 / std dev come straight from `result.monthly`.
- `p99` and `kwhAboveThreshold` require re-walking readings against
  `tariff.unitRates`; only compute when the tariff has >1 distinct daily rate
  shape (detect: more than, say, 50 unit-rate intervals over the window ⇒
  treat as time-of-use). Return `undefined` otherwise so flat tariffs don't
  show meaningless fields.

### Standout days (story stats, not just risk stats)

Risk stats are aggregates; the retrospective view also wants *named specific
days* — the narrative cut a table can't give. Add:

```ts
export interface StandoutDays {
  cheapestDay: { dateKey: string; pence: number };
  dearestDay: { dateKey: string; pence: number };
  /** Day your usage most exceeded your own daily baseline (median kWh). */
  biggestUsageDay: { dateKey: string; kwh: number; baselineKwh: number };
  /** THE narrative one: the single day where your actual tariff diverged
   *  most from the best available alternative that day. "On 12 Jan you paid
   *  £X; on Agile it'd have been £Y — the worst-timed cold snap of your year." */
  biggestGapDay?: {
    dateKey: string;
    actualPence: number;
    bestAlternative: string;
    bestAlternativePence: number;
    gapPence: number;
  };
}

export function standoutDays(
  readings: ConsumptionReading[],
  actual: SimulationResult,
  alternatives: SimulationResult[],
): StandoutDays
```

`biggestGapDay` needs per-day totals across all simulated tariffs, then the
day with the max (actual − min(alternatives)). It's the emotional core of the
retrospective screen, so get the wording data right: it must name *which*
alternative won and by how much, not just the gap size.

**Test:** hand-built 3-day set where day 2 has a spike on the actual tariff but
not on an alternative → biggestGapDay is day 2, names the right alternative.
(Risk stats: hand-built monthly map with one spike ⇒ correct worst month and
rolling-3 boundary; std dev against a known small series.)

---

## 3. Stress replay (empirical, not parametric)

**Why:** a uniform "+40%" multiplier is wrong in a specific misleading way —
in real stress events the rate *shape* changes (evening peaks blow out more
than overnight troughs), so Agile's spread widens and TOU tariffs get hurt
more than flat scaling implies. Replaying a real stressed rate window captures
this for free, and reproduces the cap's quarterly lag (SVT rises a quarter
behind Agile/Tracker) which a multiplier cannot without hand-coded assumptions.

**Add `core/stress.ts`:**

```ts
export interface StressWindow {
  label: string;        // e.g. "Conflict spike Mar–Jun 2026"
  fromMs: number;
  toMs: number;
}

/**
 * Re-price `readings` using rates drawn from a different historical window.
 * Alignment: each reading maps to the stress window by (day-of-year offset
 * from window start, local half-hour-of-day). If the stress window is shorter
 * than the consumption span, wrap/tile it; document the tiling clearly in
 * output because it's an approximation.
 *
 * Returns a SimulationResult so it slots into existing tables unchanged.
 */
export function stressReplay(
  readings: ConsumptionReading[],
  tariffStressRates: TariffRates,  // rates FETCHED for the stress window
  window: StressWindow,
): SimulationResult
```

**Important boundary:** `stressReplay` is pure and takes rates as input. The
CLI is responsible for *fetching* the stress-window rates (same
`tariffRates()` call, just with the stress window's `period_from/to`). Keep the
fetch in `cli/`, keep the alignment logic in `core/`.

**Alignment detail:** the honest mapping is by season and time-of-day, not
calendar date — you want "what would a cold February evening cost at conflict-
peak prices", so map reading→stress-rate on (month, half-hour-of-day) and take
the stress window's rate for the nearest matching slot. If the stress window
doesn't span all 12 months, only stress the months it covers and pass the rest
through at central rates; report coverage explicitly ("stress applied to 4 of
12 months") so the number is never silently partial.

**Test:** stress window with uniformly higher rates ⇒ stressed total > central
total, and the *ratio* is larger for a TOU tariff than a flat one given a
peak-weighted consumption profile (this is the whole point — assert it).

---

## CLI wiring (in `cli/index.ts`, after core is green)

- New optional env: `AS_AT_DATE` (ISO, defaults to today) — reproducibility
  anchor for as-at. The CLI builds each environment's `MonthMatchedRates` by
  fetching that tariff's rates over a window ending at `AS_AT_DATE` and long
  enough to cover as many calendar months as possible (≥12 months back ideal;
  short-history tariffs trigger the §1 fallback). `STRESS_FROM`/`STRESS_TO`
  (ISO) — the known-bad window (default the conflict spike, ~Mar–Jun 2026);
  fetched the same way into a stress `MonthMatchedRates`.
- All three environments reuse the existing `tariffRates()` fetch + disk cache;
  no new endpoints. Month-indexing is a pure transform in `core/`, the fetch
  stays in `cli/`.
- New output block, the headline (actual / as-at / stress across one axis):

  ```
  ═══ Fix-or-float: as-at now vs stress ═══
                     As-at now  Stress (label)    Δ (risk)
  Fixed (offered)    £X         £X                £0   ← insurance
  SVT (capped)       £Y         £Y'               £..
  Tracker            £Z         £Z'               £..
  Agile              £W         £W'               £..

  Worst single month:  as-at £..  |  stress £..
  Coverage warnings:   <any refuse-and-warn months from §1 fallback>
  ```

- Keep every existing table; these are additive.

---

## Out of scope (say no if asked)

- No parametric/Monte-Carlo shock model. Empirical replay only, for the
  reasons above. If richer scenarios are wanted later, add more real
  historical windows, not a synthetic generator.
- No forecasting. The tool prices scenarios; it does not predict which obtains.
- Don't touch the browser path yet — just keep core pure so it stays viable.
