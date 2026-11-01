/**
 * SolisCloud API client for the CLI. Node 20+ native fetch, zero dependencies.
 *
 * Auth is the SolisCloud HMAC scheme: every request is a POST whose signature
 * covers verb, body MD5, content type, date and path. Two live quirks found
 * against the real API (2026-11):
 *
 * - The Content-Type in the sign string AND the header must be exactly
 *   "application/json" — adding ";charset=UTF-8" (as their docs show) gets
 *   "wrong sign" back.
 * - Record epoch timestamps are encoded in the portal's configured zone
 *   (UTC+8 on these stations), not UTC. Only `timeStr` + the requested date
 *   are trustworthy; epochs are re-derived as Europe/London wall time. The
 *   returned day IS the local wall-clock day (the autumn DST day has 300
 *   5-min slots, not 288).
 *
 * Responses for completed past days are cached to disk like the Octopus
 * client's; today's (still-changing) day is never cached.
 */

import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { londonDateKey, londonWallToEpoch } from "../core/time.ts";
import type { SolarSample } from "../core/solar.ts";

const DEFAULT_BASE = "https://www.soliscloud.com:13333";
/** Politeness gap between uncached requests; the cloud rate-limits hard. */
const MIN_REQUEST_GAP_MS = 650;

export interface SolisClientOptions {
  apiId: string;
  apiSecret: string;
  baseUrl?: string;
  cacheDir: string;
  verbose?: boolean;
}

export interface SolisStation {
  id: string;
  name: string;
  /** Array size, kWp. */
  capacityKwp: number;
  /** Station record creation, epoch ms. */
  createdMs: number;
  inverterCount: number;
}

interface SolisEnvelope<T> {
  success: boolean;
  code: string;
  msg: string;
  data: T;
}

interface RawStation {
  id: string;
  stationName: string;
  capacity: number;
  createDate: number;
  inverterCount: number;
}

interface RawDayRecord {
  time: number;
  timeStr: string;
  timeZone: number;
  power: number; // PV, W
  familyLoadPower: number; // site demand, W
  bypassLoadPower: number; // backup-port demand, W
  batteryPowerZheng: number; // battery charging, W
  batteryPowerFu: number; // battery discharging, W
  psumZheng: number; // grid export, W
  psumFu: number; // grid import, W
  batteryCapacitySoc: number;
}

export class SolisClient {
  private lastRequestAt = 0;

  constructor(private readonly opts: SolisClientOptions) {
    mkdirSync(opts.cacheDir, { recursive: true });
  }

  private cachePath(path: string, body: string): string {
    const hash = createHash("sha256").update(`${path}|${body}`).digest("hex").slice(0, 24);
    return join(this.opts.cacheDir, `solis-${hash}.json`);
  }

  private async post<T>(path: string, bodyObj: unknown, cacheable: boolean): Promise<T> {
    const body = JSON.stringify(bodyObj);
    const file = this.cachePath(path, body);
    if (cacheable && existsSync(file)) {
      return JSON.parse(readFileSync(file, "utf8")) as T;
    }

    const wait = this.lastRequestAt + MIN_REQUEST_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastRequestAt = Date.now();

    if (this.opts.verbose) console.error(`POST ${path} ${body}`);
    const contentMd5 = createHash("md5").update(body).digest("base64");
    const contentType = "application/json";
    const base = (this.opts.baseUrl ?? DEFAULT_BASE).replace(/\/$/, "");

    // Long backfills make thousands of requests; ride out transient network
    // errors and retryable statuses (408 "request time out" is common from
    // this API, plus 429/5xx) with backed-off retries, re-signing each
    // attempt so the Date header stays fresh.
    let res: Response | undefined;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 2_000 * 2 ** attempt));
      const date = new Date().toUTCString();
      const toSign = ["POST", contentMd5, contentType, date, path].join("\n");
      const sign = createHmac("sha1", this.opts.apiSecret).update(toSign).digest("base64");
      try {
        res = await fetch(base + path, {
          method: "POST",
          headers: {
            "Content-MD5": contentMd5,
            "Content-Type": contentType,
            Date: date,
            Authorization: `API ${this.opts.apiId}:${sign}`,
          },
          body,
        });
      } catch (err) {
        lastErr = err;
        if (this.opts.verbose) console.error(`  retrying ${path} after network error`);
        continue;
      }
      if (res.status === 408 || res.status === 429 || res.status >= 500) {
        lastErr = new Error(`Solis API ${res.status} for ${path}`);
        if (this.opts.verbose) console.error(`  retrying ${path} after ${res.status}`);
        continue;
      }
      break;
    }
    if (!res || res.status === 408 || res.status === 429 || res.status >= 500) {
      throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
    }
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Solis API ${res.status} for ${path}: ${text.slice(0, 300)}`);
    }
    const parsed = JSON.parse(text) as SolisEnvelope<T>;
    if (!parsed.success || parsed.code !== "0") {
      throw new Error(`Solis API error for ${path}: code=${parsed.code} msg=${parsed.msg}`);
    }
    if (cacheable) writeFileSync(file, JSON.stringify(parsed.data));
    return parsed.data;
  }

  async listStations(): Promise<SolisStation[]> {
    const data = await this.post<{ page: { records: RawStation[] } }>(
      "/v1/api/userStationList",
      { pageNo: 1, pageSize: 100 },
      false,
    );
    return data.page.records.map((r) => ({
      id: r.id,
      name: r.stationName,
      capacityKwp: r.capacity,
      createdMs: r.createDate,
      inverterCount: r.inverterCount,
    }));
  }

  /**
   * One London calendar day of 5-minute samples for a station. Past days are
   * immutable and cached; `dateKey` is "YYYY-MM-DD" (London local day).
   */
  async stationDay(stationId: string, dateKey: string): Promise<SolarSample[]> {
    const isPast = dateKey < londonDateKey(Date.now());
    const records = await this.post<RawDayRecord[]>(
      "/v1/api/stationDay",
      { id: stationId, money: "GBP", time: dateKey, timeZone: 0 },
      isPast,
    );
    return normalizeDayRecords(records ?? [], dateKey);
  }
}

/**
 * Raw cloud records → pure samples. Power fields are watts; the epoch is
 * re-derived from timeStr because the cloud's own epoch field is wall time
 * encoded in the portal's zone (see module comment).
 */
export function normalizeDayRecords(records: RawDayRecord[], dateKey: string): SolarSample[] {
  return records.map((r) => ({
    epochMs: londonWallToEpoch(dateKey, r.timeStr),
    pvW: r.power ?? 0,
    loadW: (r.familyLoadPower ?? 0) + (r.bypassLoadPower ?? 0),
    battChargeW: r.batteryPowerZheng ?? 0,
    battDischargeW: r.batteryPowerFu ?? 0,
    gridImportW: r.psumFu ?? 0,
    gridExportW: r.psumZheng ?? 0,
    socPct: typeof r.batteryCapacitySoc === "number" ? r.batteryCapacitySoc : null,
  }));
}
