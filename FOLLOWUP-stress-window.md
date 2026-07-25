# Follow-up: §3 stress window is calm + under-covered — don't rename, re-aim

§3's engine is correct (seasonal alignment right; TOU σ jumps vs flat under
replay — good). Two real problems with the default config, and one scope pull-
forward.

## 1. The default stress window isn't stressed — and is mostly unpriced
- `STRESS_FROM/TO = Mar–Jun 2026` can only ever touch 8 of 24 calendar months,
  and the coverage warning confirms ~22k of ~35k readings are unpriced. The
  low stress "totals" (£458–482 vs £1.5k central) are ~83% missing data, not
  savings. It's a 4-month sample, not a year.
- Worse: those covered months are *calm*. Compare stress vs central for
  Mar–Jun 2026 in the monthly table — near-identical (2026-04 Agile £41.86 vs
  £40.93). No rate spike there to capture. The real volatility in this dataset
  is **Jan 2025** (Tracker £93.28 > SVT £86.08; gas Tracker's only losing
  month), which the current window doesn't touch.

**Do NOT rename the default to "Recent window"** — that makes the feature
honestly describe itself as inert. The fix is to *re-aim* it at a genuinely
volatile period, not relabel a calm one.

**Action:** investigate how far back Agile/Tracker **rate** history is fetchable
for region L, *independent of consumption start* (consumption begins Jul 2024,
but product rate endpoints may reach further). Then set the default stress
window to a real storm:
- **Dec 2022–Jan 2023** (wholesale crisis peak) if the rate history reaches
  that far — this is the proper stress test.
- Else **Jan 2025** as the honest in-window candidate.
- If nothing genuinely stressed is fetchable, keep §3 opt-in and make the
  default an explicit "no stress window available in your rate history" rather
  than a silent calm window. Record as a finding.

Whatever window is chosen, it must have near-full coverage for the months it
spans, or the total stays meaningless — carry the coverage % and refuse to
print a headline total below some coverage threshold (reuse the insufficient-
data pattern).

## 2. Pull the per-month coverage fix forward into §D (don't leave as follow-up)
The monthly `£0.00` ambiguity you flagged (can't tell "free" from "no data") is
not an orphan follow-up — it's the **foundation §1's month-matching needs**, and
it's the same change as §0.2.1's short-history guard (§D), which is precisely
about per-month coverage honesty. Add `unpricedReadings` (or a coverage flag)
per-month to `MonthlyCost` as part of §D, before §1. One fix, three consumers
(monthly table, §D, §1).

## Sequence unchanged otherwise
Re-aim the stress window + verify coverage → §D (incl. the per-month coverage
field) → §1 → rest of v0.2.1. Still don't run §D and §1 concurrently (same
`core/` files).
