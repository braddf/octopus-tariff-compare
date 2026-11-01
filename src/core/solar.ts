/**
 * Solar/battery disaggregation: pure aggregation of inverter power samples
 * into half-hourly energy series. Zero I/O, epoch ms only — the Solis client
 * in src/cli/ normalises raw cloud records into `SolarSample`s before they
 * get here.
 *
 * The six flows per sample are the full site energy identity:
 *   load = pv + battDischarge + gridImport − battCharge − gridExport − losses
 */

export interface SolarSample {
  /** Sample instant, epoch ms UTC. */
  epochMs: number;
  pvW: number;
  /** Household/site demand as the inverter meters it. */
  loadW: number;
  battChargeW: number;
  battDischargeW: number;
  gridImportW: number;
  gridExportW: number;
  /** Battery state of charge, %, or null when no battery reports. */
  socPct: number | null;
}

export interface SolarHalfHour {
  /** Interval start, epoch ms UTC (aligned to a half-hour boundary). */
  startMs: number;
  pvKwh: number;
  loadKwh: number;
  battChargeKwh: number;
  battDischargeKwh: number;
  importKwh: number;
  exportKwh: number;
  /** SOC at the last sample in the interval, %, or null. */
  socPct: number | null;
  /** Samples contributing — nominal cadence is 5 min, so 6 is full coverage. */
  samples: number;
}

const HALF_HOUR_MS = 1_800_000;

/** Nominal samples per half-hour at the 5-minute cloud cadence. */
export const SAMPLES_PER_HALF_HOUR = 6;

/**
 * Mean-power integration of samples into half-hourly kWh. Each bucket's
 * energy is the mean of its samples × 0.5 h, so a bucket with gaps assumes
 * the missing intervals looked like the ones observed; `samples` lets the
 * caller judge coverage rather than trusting thin buckets silently.
 */
export function aggregateHalfHourly(samples: SolarSample[]): SolarHalfHour[] {
  const buckets = new Map<number, SolarSample[]>();
  for (const s of samples) {
    const startMs = Math.floor(s.epochMs / HALF_HOUR_MS) * HALF_HOUR_MS;
    const bucket = buckets.get(startMs);
    if (bucket) bucket.push(s);
    else buckets.set(startMs, [s]);
  }
  const out: SolarHalfHour[] = [];
  for (const [startMs, group] of buckets) {
    const mean = (f: (s: SolarSample) => number): number =>
      group.reduce((acc, s) => acc + f(s), 0) / group.length;
    const toKwh = (meanW: number): number => (meanW * 0.5) / 1000;
    const last = group.reduce((a, b) => (b.epochMs > a.epochMs ? b : a));
    out.push({
      startMs,
      pvKwh: toKwh(mean((s) => s.pvW)),
      loadKwh: toKwh(mean((s) => s.loadW)),
      battChargeKwh: toKwh(mean((s) => s.battChargeW)),
      battDischargeKwh: toKwh(mean((s) => s.battDischargeW)),
      importKwh: toKwh(mean((s) => s.gridImportW)),
      exportKwh: toKwh(mean((s) => s.gridExportW)),
      socPct: last.socPct,
      samples: group.length,
    });
  }
  return out.sort((a, b) => a.startMs - b.startMs);
}

/** Sum a field across half-hours. */
export function totalKwh(halfHours: SolarHalfHour[], field: keyof Pick<SolarHalfHour, "pvKwh" | "loadKwh" | "battChargeKwh" | "battDischargeKwh" | "importKwh" | "exportKwh">): number {
  return halfHours.reduce((acc, hh) => acc + hh[field], 0);
}
