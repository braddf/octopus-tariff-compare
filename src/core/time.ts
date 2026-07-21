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
