/**
 * Pure helpers for the multi-site runner (sites.ts): no I/O, no console.
 * Kept separate so they can be unit-tested without a client.
 */

import type { ConsumptionReading, TariffRates } from "../core/types.ts";
import {
  parseTariffCode,
  type Account,
  type AccountAgreement,
  type AccountProperty,
  type ElectricityMeterPoint,
  type GraphQLProperty,
} from "./octopus.ts";

/**
 * A meter point carries several serials after an exchange, and some return no
 * data. Merge whatever came back into one series: sorted by start, with a
 * duplicate startMs resolved in favour of the first occurrence.
 */
export function mergeSerialReadings(perSerial: ConsumptionReading[][]): ConsumptionReading[] {
  const all = perSerial.flat().sort((a, b) => a.startMs - b.startMs);
  const out: ConsumptionReading[] = [];
  for (const r of all) {
    if (out.length > 0 && out[out.length - 1]!.startMs === r.startMs) continue;
    out.push(r);
  }
  return out;
}

/** GSP region letter from the first agreement whose tariff code parses. */
export function regionFromAgreements(agreements: AccountAgreement[]): string | undefined {
  for (const a of agreements) {
    const parsed = parseTariffCode(a.tariff_code);
    if (parsed) return parsed.region;
  }
  return undefined;
}

export function splitMeterPoints(property: AccountProperty): {
  imports: ElectricityMeterPoint[];
  exports: ElectricityMeterPoint[];
} {
  const points = property.electricity_meter_points ?? [];
  return {
    imports: points.filter((p) => !p.is_export),
    exports: points.filter((p) => !!p.is_export),
  };
}

export function siteLabel(accountNumber: string, property: AccountProperty): string {
  const where = [property.address_line_1, property.postcode].filter((s): s is string => !!s && s.trim() !== "");
  return `${where.length > 0 ? where.join(", ") : "(no address)"} (account ${accountNumber})`;
}

/**
 * Map a GraphQL account response onto the REST Account shape, so the rest of
 * the pipeline runs unchanged. GraphQL differences handled here:
 * - camelCase fields → REST snake_case;
 * - agreements without a tariff code are dropped (nothing downstream can use them);
 * - GraphQL has no is_export, so a point is export when any agreement's tariff
 *   code contains OUTGOING or EXPORT, import otherwise;
 * - a point with zero meters AND zero agreements is unanalysable — returned in
 *   skippedMpans (likely an in-progress registration) and left off the account.
 */
export function accountFromGraphQL(
  accountNumber: string,
  gqlProperties: GraphQLProperty[],
): { account: Account; skippedMpans: string[] } {
  const skippedMpans: string[] = [];
  const properties: AccountProperty[] = gqlProperties.map((p) => {
    const points: ElectricityMeterPoint[] = [];
    for (const mp of p.electricityMeterPoints ?? []) {
      const meters = mp.meters ?? [];
      const rawAgreements = mp.agreements ?? [];
      if (meters.length === 0 && rawAgreements.length === 0) {
        skippedMpans.push(mp.mpan);
        continue;
      }
      const agreements: AccountAgreement[] = [];
      for (const a of rawAgreements) {
        const code = a.tariff?.tariffCode;
        if (code) agreements.push({ tariff_code: code, valid_from: a.validFrom, valid_to: a.validTo });
      }
      points.push({
        mpan: mp.mpan,
        is_export: agreements.some(
          (a) => a.tariff_code.includes("OUTGOING") || a.tariff_code.includes("EXPORT"),
        ),
        meters: meters.map((m) => ({ serial_number: m.serialNumber })),
        agreements,
      });
    }
    return {
      address_line_1: p.address ?? undefined,
      postcode: p.postcode ?? undefined,
      electricity_meter_points: points,
    };
  });
  return { account: { number: accountNumber, properties }, skippedMpans };
}

/**
 * Codes of agreements live inside [fromMs, toMs) whose fetched tariff has no
 * unit rate covering any part of that agreement's window. Intelligent Octopus
 * Go is the known case: standing charge published, unit rates not.
 */
export function agreementsWithoutUnitRates(
  agreements: AccountAgreement[],
  tariff: TariffRates,
  fromMs: number,
  toMs: number,
): string[] {
  const codes: string[] = [];
  for (const a of agreements) {
    const aFrom = Math.max(Date.parse(a.valid_from), fromMs);
    const aTo = Math.min(a.valid_to ? Date.parse(a.valid_to) : Number.POSITIVE_INFINITY, toMs);
    if (aFrom >= aTo) continue;
    const covered = tariff.unitRates.some((r) => r.validFromMs < aTo && r.validToMs > aFrom);
    if (!covered && !codes.includes(a.tariff_code)) codes.push(a.tariff_code);
  }
  return codes;
}
