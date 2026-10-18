import { describe, expect, it } from "vitest";
import {
  agreementsWithoutUnitRates,
  mergeSerialReadings,
  regionFromAgreements,
  siteLabel,
  splitMeterPoints,
} from "../src/cli/sitemodel.ts";
import type { AccountAgreement, ElectricityMeterPoint } from "../src/cli/octopus.ts";
import type { ConsumptionReading, TariffRates } from "../src/core/types.ts";

const HH = 30 * 60_000;
const r = (startMs: number, kwh: number): ConsumptionReading => ({ startMs, endMs: startMs + HH, kwh });
const agr = (tariff_code: string, valid_from = "2025-01-01T00:00:00Z", valid_to: string | null = null): AccountAgreement => ({
  tariff_code,
  valid_from,
  valid_to,
});
const point = (mpan: string, is_export?: boolean): ElectricityMeterPoint => ({ mpan, is_export, agreements: [] });

describe("mergeSerialReadings", () => {
  it("returns empty for no input or only empty serials", () => {
    expect(mergeSerialReadings([])).toEqual([]);
    expect(mergeSerialReadings([[], []])).toEqual([]);
  });

  it("passes a single serial through", () => {
    const a = [r(0, 1), r(HH, 2)];
    expect(mergeSerialReadings([a])).toEqual(a);
  });

  it("concatenates disjoint serials in start order", () => {
    const old = [r(0, 1), r(HH, 2)];
    const current = [r(2 * HH, 3), r(3 * HH, 4)];
    expect(mergeSerialReadings([current, old]).map((x) => x.startMs)).toEqual([0, HH, 2 * HH, 3 * HH]);
  });

  it("keeps the first occurrence of a duplicate startMs", () => {
    const merged = mergeSerialReadings([[r(0, 1), r(HH, 2)], [r(HH, 99), r(2 * HH, 3)]]);
    expect(merged.map((x) => x.startMs)).toEqual([0, HH, 2 * HH]);
    expect(merged[1]!.kwh).toBe(2);
  });

  it("sorts unsorted input", () => {
    const merged = mergeSerialReadings([[r(2 * HH, 3), r(0, 1), r(HH, 2)]]);
    expect(merged.map((x) => x.kwh)).toEqual([1, 2, 3]);
  });

  it("does not mutate its inputs", () => {
    const a = [r(HH, 2), r(0, 1)];
    mergeSerialReadings([a]);
    expect(a.map((x) => x.startMs)).toEqual([HH, 0]);
  });
});

describe("regionFromAgreements", () => {
  it("reads the region letter from a valid code", () => {
    expect(regionFromAgreements([agr("E-1R-VAR-22-11-01-H")])).toBe("H");
  });

  it("skips unparseable codes and finds a later valid one", () => {
    expect(regionFromAgreements([agr("nonsense"), agr("E-1R-OUTGOING-VAR-24-10-26-H")])).toBe("H");
  });

  it("returns undefined when nothing parses", () => {
    expect(regionFromAgreements([agr("junk"), agr("also-junk")])).toBeUndefined();
    expect(regionFromAgreements([])).toBeUndefined();
  });
});

describe("splitMeterPoints", () => {
  it("splits on is_export truthiness", () => {
    const { imports, exports } = splitMeterPoints({
      electricity_meter_points: [point("1", false), point("2", true), point("3", undefined)],
    });
    expect(imports.map((p) => p.mpan)).toEqual(["1", "3"]);
    expect(exports.map((p) => p.mpan)).toEqual(["2"]);
  });

  it("handles a property with no electricity points", () => {
    expect(splitMeterPoints({})).toEqual({ imports: [], exports: [] });
  });
});

describe("siteLabel", () => {
  it("joins address and postcode with the account number", () => {
    expect(siteLabel("A-123", { address_line_1: "1 Farm Lane", postcode: "AB1 2CD" })).toBe(
      "1 Farm Lane, AB1 2CD (account A-123)",
    );
  });

  it("falls back when the address is missing", () => {
    expect(siteLabel("A-123", { postcode: "AB1 2CD" })).toBe("AB1 2CD (account A-123)");
    expect(siteLabel("A-123", {})).toBe("(no address) (account A-123)");
  });

  it("falls back when the postcode is missing", () => {
    expect(siteLabel("A-123", { address_line_1: "1 Farm Lane" })).toBe("1 Farm Lane (account A-123)");
  });
});

describe("agreementsWithoutUnitRates", () => {
  const tariff = (unitRates: TariffRates["unitRates"]): TariffRates => ({
    productCode: "P",
    tariffCode: "E-1R-P-H",
    fuel: "electricity",
    displayName: "Actual",
    unitRates,
    standingCharges: [],
  });
  const from = Date.parse("2025-01-01T00:00:00Z");
  const to = Date.parse("2026-01-01T00:00:00Z");

  it("flags an agreement whose window has no unit rate", () => {
    expect(agreementsWithoutUnitRates([agr("E-1R-IOG-H")], tariff([]), from, to)).toEqual(["E-1R-IOG-H"]);
  });

  it("does not flag an agreement covered by a rate", () => {
    const covered = tariff([{ validFromMs: from, validToMs: Number.POSITIVE_INFINITY, pencePerUnitIncVat: 20 }]);
    expect(agreementsWithoutUnitRates([agr("E-1R-VAR-H")], covered, from, to)).toEqual([]);
  });

  it("ignores agreements outside the window", () => {
    const old = agr("E-1R-OLD-H", "2020-01-01T00:00:00Z", "2020-06-01T00:00:00Z");
    expect(agreementsWithoutUnitRates([old], tariff([]), from, to)).toEqual([]);
  });
});
