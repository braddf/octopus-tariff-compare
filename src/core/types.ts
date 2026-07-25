/**
 * Core domain types. Pure data, no I/O — safe to share between the CLI
 * and a future browser frontend.
 *
 * Convention: all instants are epoch milliseconds (UTC). We normalise at the
 * fetch boundary and never touch local time except for display bucketing
 * (months, peak windows), which is done explicitly in Europe/London.
 */

/** One half-hourly (or daily, for gas) consumption reading. */
export interface ConsumptionReading {
  /** Interval start, epoch ms UTC. */
  startMs: number;
  /** Interval end, epoch ms UTC. */
  endMs: number;
  /** Energy in kWh (gas already converted from m³ if applicable). */
  kwh: number;
}

/** A priced interval — used for both unit rates and standing charges. */
export interface RateInterval {
  /** Epoch ms UTC. */
  validFromMs: number;
  /** Epoch ms UTC. Open-ended intervals use Number.POSITIVE_INFINITY. */
  validToMs: number;
  /** Pence, including VAT. Unit rates: p/kWh. Standing charges: p/day. */
  pencePerUnitIncVat: number;
}

export type Fuel = "electricity" | "gas";

/** Everything needed to cost a fuel on one tariff. */
export interface TariffRates {
  productCode: string;
  tariffCode: string;
  fuel: Fuel;
  displayName: string;
  /** Sorted ascending by validFromMs. Half-hourly for Agile, sparse for flat tariffs. */
  unitRates: RateInterval[];
  /** Sorted ascending by validFromMs. */
  standingCharges: RateInterval[];
}

/** Cost simulation output for one tariff over the analysis window. */
export interface SimulationResult {
  tariff: TariffRates;
  totalKwh: number;
  /** Pence inc VAT. */
  unitCostPence: number;
  standingChargePence: number;
  totalPence: number;
  effectivePencePerKwh: number;
  /** Number of half-hours we could not price (rate gap). Should be 0. */
  unpricedReadings: number;
  /** Total readings considered, priced or not — denominator for coverage %. */
  totalReadings: number;
  /** Keyed "YYYY-MM" (Europe/London). */
  monthly: Map<string, MonthlyCost>;
}

export interface MonthlyCost {
  kwh: number;
  unitCostPence: number;
  standingChargePence: number;
  totalPence: number;
  /** Readings in this month we couldn't price — £0.00 above may mean "no data," not "free." */
  unpricedReadings: number;
  totalReadings: number;
}

/** Consumption profile stats used to explain *why* a tariff wins/loses. */
export interface UsageProfile {
  totalKwh: number;
  days: number;
  avgDailyKwh: number;
  /** Share of kWh consumed 16:00–19:00 Europe/London. */
  peakShare: number;
  /** Share of kWh consumed 00:00–07:00 Europe/London. */
  overnightShare: number;
}
