# Farm survey checklist — October 2026 visit

Everything still unknown, ordered by how much it's worth. Sources:
`HANDOFF-farm-multisite.md` open gaps, as of 2026-10-18.

## 1. Money first: export registration (likely worth more than any tariff switch)

The Farm has new PV and **no export MPAN** — generation is leaving the meter
unpaid. Old Dairy's smaller array earned **£771 in 9 months** at 12p/kWh, so
the Farm's 34 panels are plausibly leaking £1,000+/year.

**Update from the 2026-10-18 run:** the Barn's account now carries a second
MPAN with no meters and no agreements — that looks like an export registration
in progress (it also breaks the REST account endpoint, which 500s).

- [ ] Confirm the Barn's export registration is actually in flight (installer
      or Octopus) and what rate it will land on — don't let it default to SEG.
- [ ] Ask FiL / the installer: was a DNO (G98/G99) application submitted for
      the **Farm** system, like the farmhouse's pending one? Or never submitted?
  - If in the queue → chase the installer/DNO for status.
  - If never submitted → the action is a DNO application then Octopus Outgoing.
- [ ] Why was the Barn's **Intelligent Octopus Go abandoned after 10 days**
      (21 Sep → 1 Oct) in favour of Go Fixed 12M? If it was a Zappi/car
      compatibility hiccup it may be worth another look — IOG's window is 6h
      vs Go's 5h, whole-property, and usually cheaper per kWh.
- [ ] Does the Barn's Go Fixed 12M have exit fees? (On it until Oct 2027.)
- [ ] What does the **farmhouse DNO application** actually cover — the old FiT
      array, or new panels/storage? (Matters: FiT can't be claimed on new panels,
      and metered export could displace the deemed 50% on the old array — a loss.)

## 2. Farmhouse FiT paperwork (FiL said he'd check it this October)

- [ ] Generation rate — we've assumed **76p/kWh**; confirm from a FiT statement.
- [ ] Export basis — deemed at 50%? Confirm.
- [ ] Installation date / capacity on the paperwork.

## 3. Battery & inverter specs (blocks all dispatch modelling)

On the inverter stickers / Solis portal / installer handover docs:

- [ ] **Solis inverter model numbers** (Barn + Farm) — the AC rating is the real
      charge/discharge cap, not the 280 A cell limit.
- [ ] Max **charge** current (we only have discharge: 280 A).
- [ ] **Depth-of-discharge setting** (32.1 kWh nominal is probably ~29 usable).
- [ ] **Old Dairy's battery**: capacity and commissioning date — it's a separate,
      probably older install than the two 32 kWh ones (12 Sept 2026).

## 4. Contracts & tariffs

- [ ] **Commercial (Farm/campsite) contract**: unit rate, standing charge, and
      **end date** — it's "Shape Shifter", 23.7 MWh/yr, the biggest prize.
- [ ] **Barn's 12-month fixed**: which product, and when does it end?
- [ ] **Old Dairy IOG fixed**: start/end date of the 12M term (exit terms if any).

## 5. Data pulls while on the farm wifi (CSV exports, no API builds needed)

- [ ] **Solis portal** CSV export: generation history for Old Dairy, Barn, Farm
      arrays (per-array — commissioning dates differ: Old Dairy ~Jan 2026,
      the others ~June 2026).
- [ ] **Solarman** CSV for the old 12-panel farm set (expect gaps, that's fine).
- [ ] **myenergi/Zappi** session history for both Zappis — lets us net guest EV
      charging out of Old Dairy's demand.
- [ ] A **real Octopus bill** for Old Dairy (and ideally the Farm) to sanity-check
      the import totals before trusting any model.

## 6. Smaller confirmations

- [ ] PV commissioning date for Barn + Farm sets — recollection says 2026-06-05;
      meter data supports June but not the exact day.
- [ ] Panel counts and wattage per array (Old Dairy's "~20" is a guess).
- [ ] Campsite season dates (when does the commercial load swing?).
- [ ] How the batteries are currently programmed (charge window? self-use mode?)
      — affects interpreting post-Sept-2026 meter data.
