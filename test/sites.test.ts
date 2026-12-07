import { describe, expect, it } from "vitest";
import {
  accountFromGraphQL,
  agreementsWithoutUnitRates,
  mergeSerialReadings,
  regionFromAgreements,
  siteLabel,
  splitMeterPoints,
} from "../src/cli/sitemodel.ts";
import type {
  AccountAgreement,
  ElectricityMeterPoint,
  GraphQLElectricityMeterPoint,
  GraphQLProperty,
} from "../src/cli/octopus.ts";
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

describe("accountFromGraphQL", () => {
  const gqlAgr = (
    tariffCode: string | undefined,
    validFrom = "2025-01-01T00:00:00Z",
    validTo: string | null = null,
  ) => ({ validFrom, validTo, tariff: tariffCode === undefined ? null : { tariffCode } });
  const gqlPoint = (
    mpan: string,
    meters: string[],
    agreements: ReturnType<typeof gqlAgr>[],
  ): GraphQLElectricityMeterPoint => ({
    mpan,
    meters: meters.map((serialNumber) => ({ serialNumber })),
    agreements,
  });
  const prop = (points: GraphQLElectricityMeterPoint[]): GraphQLProperty => ({
    address: "Stone Barn",
    postcode: "AB1 2CD",
    electricityMeterPoints: points,
  });

  it("maps camelCase fields onto the REST snake_case shapes", () => {
    const { account, skippedMpans } = accountFromGraphQL("A-1", [
      prop([gqlPoint("1000", ["S1"], [gqlAgr("E-1R-VAR-22-11-01-H", "2025-01-01T00:00:00Z", "2025-06-01T00:00:00Z")])]),
    ]);
    expect(skippedMpans).toEqual([]);
    expect(account.number).toBe("A-1");
    const property = account.properties[0]!;
    expect(property.address_line_1).toBe("Stone Barn");
    expect(property.postcode).toBe("AB1 2CD");
    const point = property.electricity_meter_points![0]!;
    expect(point.mpan).toBe("1000");
    expect(point.meters).toEqual([{ serial_number: "S1" }]);
    expect(point.agreements).toEqual([
      { tariff_code: "E-1R-VAR-22-11-01-H", valid_from: "2025-01-01T00:00:00Z", valid_to: "2025-06-01T00:00:00Z" },
    ]);
  });

  it("marks points as export when a tariff code contains OUTGOING or EXPORT", () => {
    const { account } = accountFromGraphQL("A-1", [
      prop([
        gqlPoint("1", ["S1"], [gqlAgr("E-1R-OUTGOING-FIX-12M-H")]),
        gqlPoint("2", ["S2"], [gqlAgr("E-1R-EXPORT-VAR-H")]),
        gqlPoint("3", ["S3"], [gqlAgr("E-1R-VAR-22-11-01-H")]),
      ]),
    ]);
    const points = account.properties[0]!.electricity_meter_points!;
    expect(points.map((p) => !!p.is_export)).toEqual([true, true, false]);
  });

  it("skips a point with zero meters and zero agreements, naming its MPAN", () => {
    const { account, skippedMpans } = accountFromGraphQL("A-1", [
      prop([gqlPoint("9999", [], []), gqlPoint("1000", ["S1"], [gqlAgr("E-1R-VAR-22-11-01-H")])]),
    ]);
    expect(skippedMpans).toEqual(["9999"]);
    expect(account.properties[0]!.electricity_meter_points!.map((p) => p.mpan)).toEqual(["1000"]);
  });

  it("keeps a point that has meters but no agreements, as import", () => {
    const { account, skippedMpans } = accountFromGraphQL("A-1", [prop([gqlPoint("1000", ["S1"], [])])]);
    expect(skippedMpans).toEqual([]);
    const point = account.properties[0]!.electricity_meter_points![0]!;
    expect(point.is_export).toBe(false);
    expect(point.agreements).toEqual([]);
  });

  it("drops agreements without a tariff code but keeps the point", () => {
    const { account } = accountFromGraphQL("A-1", [
      prop([gqlPoint("1000", ["S1"], [gqlAgr(undefined), gqlAgr("E-1R-VAR-22-11-01-H")])]),
    ]);
    const point = account.properties[0]!.electricity_meter_points![0]!;
    expect(point.agreements.map((a) => a.tariff_code)).toEqual(["E-1R-VAR-22-11-01-H"]);
  });

  it("tolerates null arrays and missing address", () => {
    const { account, skippedMpans } = accountFromGraphQL("A-1", [
      { address: null, postcode: null, electricityMeterPoints: null },
      prop([{ mpan: "7777", meters: null, agreements: null }]),
    ]);
    expect(account.properties[0]).toEqual({
      address_line_1: undefined,
      postcode: undefined,
      electricity_meter_points: [],
    });
    expect(skippedMpans).toEqual(["7777"]);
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
