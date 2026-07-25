# Handoff note: wire §3 (stress replay) into the CLI now — standalone

**Context / correcting a spec ambiguity.** SPEC-v0.2's CLI-wiring section
bundled the §3 stress column and the §1 as-at column into one combined
"fix-or-float" table, which made it *look* like §3's CLI wiring should wait for
§1. That bundling is an artifact of how the spec was drafted (they were going to
land together), NOT a real dependency. Wire §3 into the CLI now. Only the
*combined* as-at-vs-stress headline block waits for §1.

**Why now, not after §1.** §3 output is currently invisible (core `stressReplay`
is done + tested, but nothing calls it from the CLI), so it can't be
sanity-checked. §1 builds month-matching on the *same* rate-handling code §3
uses. Any subtlety in §3's seasonal alignment or cap-lag behaviour must be
caught in isolated §3 output BEFORE §1 stacks on top — otherwise a §3 bug gets
discovered only after §1 is built over it (the expensive ordering).

**Scope of this task — deliberately small, ~20–30 lines, additive only:**
1. Read `STRESS_FROM` / `STRESS_TO` env (ISO). Default to the conflict-spike
   window (~2026-03-01 → 2026-06-30) if unset, or leave the stress column off
   when unset — your call, but document which.
2. For each already-simulated tariff, fetch that stress window's rates (reuse
   the existing `tariffRates()` fetch + disk cache — same code path as every
   other rate fetch) and call `stressReplay(readings, stressRates, window)`.
3. Add the resulting `SimulationResult` as ONE more column to the tables that
   already exist (`printComparisonTable`, monthly, risk). These functions
   already consume `SimulationResult` — no new display machinery needed.

**Do NOT build** the combined "as-at now vs stress" headline table
(SPEC-v0.2 CLI section). That needs §1's as-at result and comes with §1. What
you build now is a plain stress column alongside the existing central columns.
This is additive — §1 later adds an as-at column to the same tables without
reshaping or removing the stress column. No rework.

**Critical correctness check — same failure class as the fixed-code bug.**
The stress-window fetch needs REAL published rates for Mar–Jun 2026. If the
product codes for that window are wrong or the data is sparse, `stressReplay`
prices against gaps and silently understates — exactly how "12M Fixed" showed
£1.78 for two years. So:
- Carry the same `unpricedReadings` / coverage warning the comparison table
  already has, on the stress column too.
- If the stress column comes back suspiciously *mild* (stress ≈ central, or
  stress < central), that's the tell that the fetch hit gaps — investigate the
  window's product codes before trusting it.

**Expected sane result to eyeball:** under conflict-window rates, Jan-2025-type
cold months should blow out *harder* for Agile/Tracker than central, and SVT
should rise a quarter *behind* Agile/Tracker (the cap lag) rather than tracking
them. If SVT moves in lockstep with Agile under stress, the cap-lag handling is
likely wrong.

**After this:** get the stress output in front of Brad to sanity-check, THEN
proceed to the v0.2.1 correctness guards (steps E + D — absent/zero fuel, short-
history annualisation) and only then §1. Do not run the v0.2.1 guards and §1
concurrently — same `core/` files (`time.ts`, `simulate.ts`), no JSON-contract
wall to keep them apart.
