/**
 * Local-time helpers. The *only* place we care about local time is display
 * bucketing (which month a half-hour belongs to, whether it's in the 4–7pm
 * peak window). All joins between consumption and rates happen on epoch ms.
 *
 * Intl-based rather than manual offset arithmetic so BST/GMT transitions are
 * handled by the platform. Formatter reused; ~35k rows is fine.
 */

const londonParts = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London",
  year: "numeric",
  month: "2-digit",
  hour: "2-digit",
  hour12: false,
});

export interface LondonBucket {
  /** "YYYY-MM" */
  yearMonth: string;
  /** 0–23 local hour */
  hour: number;
}

const cache = new Map<number, LondonBucket>();

export function londonBucket(epochMs: number): LondonBucket {
  // Half-hour intervals repeat, so cache on the hour boundary they fall in.
  const hourKey = Math.floor(epochMs / 3_600_000);
  const cached = cache.get(hourKey);
  if (cached) return cached;

  const parts = londonParts.formatToParts(epochMs);
  let year = "",
    month = "",
    hourStr = "";
  for (const p of parts) {
    if (p.type === "year") year = p.value;
    else if (p.type === "month") month = p.value;
    else if (p.type === "hour") hourStr = p.value;
  }
  // Intl quirk: midnight can come back as "24".
  const hour = hourStr === "24" ? 0 : Number(hourStr);
  const bucket: LondonBucket = { yearMonth: `${year}-${month}`, hour };
  cache.set(hourKey, bucket);
  return bucket;
}

/** Local-date key "YYYY-MM-DD" in Europe/London, for per-day grouping. */
const londonDateFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/London",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const dateCache = new Map<number, string>();

export function londonDateKey(epochMs: number): string {
  const hourKey = Math.floor(epochMs / 3_600_000);
  const cached = dateCache.get(hourKey);
  if (cached) return cached;
  const key = londonDateFmt.format(epochMs); // en-CA gives YYYY-MM-DD
  dateCache.set(hourKey, key);
  return key;
}

export const PEAK_START_HOUR = 16; // 4pm local
export const PEAK_END_HOUR = 19; // up to but not including 7pm

export function isPeakHour(hour: number): boolean {
  return hour >= PEAK_START_HOUR && hour < PEAK_END_HOUR;
}

export function isOvernightHour(hour: number): boolean {
  return hour >= 0 && hour < 7;
}

/** Local calendar month, 1–12 (year-agnostic — used for season-only matching). */
export function londonMonth(epochMs: number): number {
  return Number(londonBucket(epochMs).yearMonth.slice(5, 7));
}

export type HeatingTier = "deep-winter" | "shoulder" | "summer";

const HEATING_TIER_BY_MONTH: Record<number, HeatingTier> = {
  12: "deep-winter",
  1: "deep-winter",
  2: "deep-winter",
  3: "shoulder",
  4: "shoulder",
  10: "shoulder",
  11: "shoulder",
  5: "summer",
  6: "summer",
  7: "summer",
  8: "summer",
  9: "summer",
};

/** Coldest-to-hottest ordering of UK calendar months by typical heating demand. */
const HEATING_RANK_ORDER = [1, 2, 12, 3, 11, 4, 10, 5, 9, 6, 8, 7];

/**
 * Position (0 = coldest) in a heating-demand ordering, for measuring
 * seasonal-fallback distance. Deliberately NOT abs(m1 - m2): that metric
 * calls Jan/Dec "11 apart" when they're climatically adjacent.
 */
export function heatingRank(month: number): number {
  return HEATING_RANK_ORDER.indexOf(month);
}

/** Coarse heating-demand band. A fallback is only "quiet" within one tier. */
export function heatingTier(month: number): HeatingTier {
  return HEATING_TIER_BY_MONTH[month]!;
}

/**
 * The UTC instant of local midnight on the 1st of (year, monthIndex0) in
 * Europe/London. `monthIndex0` is 0-indexed (Jan = 0) and may be negative or
 * >11 — Date.UTC rolls the year over/underflow correctly, same as native Date
 * arithmetic.
 *
 * Needed anywhere a window boundary must land on a true *local* calendar
 * month edge (e.g. core/asat.ts's environmentWindow): a plain UTC-midnight
 * guess is off by the local UTC offset during BST, which would otherwise
 * leak the last local half-hour of one month into the next month's bucket.
 */
export function londonMonthStartUTC(year: number, monthIndex0: number): number {
  const guessMs = Date.UTC(year, monthIndex0, 1, 0, 0, 0);
  const parts = londonParts.formatToParts(guessMs);
  const hourStr = parts.find((p) => p.type === "hour")?.value ?? "00";
  const hour = hourStr === "24" ? 0 : Number(hourStr);
  return guessMs - hour * 3_600_000;
}

const wallParts = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/London",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

/** London wall-clock time of an instant, re-encoded as if it were UTC. */
function londonWallMs(epochMs: number): number {
  const p: Record<string, string> = {};
  for (const part of wallParts.formatToParts(epochMs)) p[part.type] = part.value;
  const hour = p.hour === "24" ? 0 : Number(p.hour);
  return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), hour, Number(p.minute), Number(p.second));
}

/**
 * UTC instant of a Europe/London wall-clock time ("YYYY-MM-DD" + "HH:mm[:ss]").
 *
 * Needed where a data source timestamps in local wall time (the Solis cloud
 * encodes its epoch field in the portal's configured zone, not UTC, so only
 * the wall-clock string is trustworthy). At the autumn DST transition the
 * 01:00–02:00 wall hour occurs twice; this resolves to one of the two valid
 * instants — an accepted one-hour-per-year ambiguity.
 */
export function londonWallToEpoch(dateKey: string, timeStr: string): number {
  const [y, mo, d] = dateKey.split("-").map(Number);
  const [h, mi, s] = timeStr.split(":").map(Number);
  const target = Date.UTC(y!, mo! - 1, d!, h!, mi ?? 0, s ?? 0);
  // Fixed-point iteration: adjust the guess by how far its wall time misses.
  let epoch = target;
  for (let i = 0; i < 3; i++) {
    const miss = londonWallMs(epoch) - target;
    if (miss === 0) break;
    epoch -= miss;
  }
  return epoch;
}

const halfHourParts = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const halfHourCache = new Map<number, number>();

/** 0–47: local half-hour-of-day slot (0 = 00:00–00:30, 47 = 23:30–00:00). */
export function londonHalfHourSlot(epochMs: number): number {
  const halfHourKey = Math.floor(epochMs / 1_800_000);
  const cached = halfHourCache.get(halfHourKey);
  if (cached !== undefined) return cached;

  const parts = halfHourParts.formatToParts(epochMs);
  let hourStr = "",
    minStr = "";
  for (const p of parts) {
    if (p.type === "hour") hourStr = p.value;
    else if (p.type === "minute") minStr = p.value;
  }
  const hour = hourStr === "24" ? 0 : Number(hourStr);
  const slot = hour * 2 + (Number(minStr) >= 30 ? 1 : 0);
  halfHourCache.set(halfHourKey, slot);
  return slot;
}
