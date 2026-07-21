import { describe, expect, it } from "vitest";
import { stitchAgreements, type AgreementRates } from "../src/cli/tariffs.ts";
import { parseTariffCode } from "../src/cli/octopus.ts";
import type { RateInterval, TariffRates } from "../src/core/types.ts";
import { rateAt } from "../src/core/simulate.ts";

function tariff(code: string, unitRates: RateInterval[], standing = 50): TariffRates {
  return {
    productCode: code,
    tariffCode: `E-1R-${code}-K`,
    fuel: "electricity",
    displayName: code,
    unitRates,
    standingCharges: [
      { validFromMs: 0, validToMs: Number.POSITIVE_INFINITY, pencePerUnitIncVat: standing },
    ],
  };
}

const open = (from: number, pence: number): RateInterval => ({
  validFromMs: from,
  validToMs: Number.POSITIVE_INFINITY,
  pencePerUnitIncVat: pence,
});

describe("parseTariffCode", () => {
  it("splits a standard electricity code", () => {
    expect(parseTariffCode("E-1R-VAR-22-11-01-K")).toEqual({
      fuel: "electricity",
      rateCount: 1,
      productCode: "VAR-22-11-01",
      region: "K",
    });
  });
  it("splits gas and dual-rate codes", () => {
    expect(parseTariffCode("G-1R-SILVER-24-07-01-A")?.fuel).toBe("gas");
    expect(parseTariffCode("E-2R-VAR-22-11-01-K")?.rateCount).toBe(2);
  });
  it("rejects junk", () => {
    expect(parseTariffCode("nonsense")).toBeUndefined();
  });
});

describe("stitchAgreements", () => {
  it("clips each agreement's rates to its own window", () => {
    // Both products have open-ended histories, but the agreements partition time.
    const agreements: AgreementRates[] = [
      { rates: tariff("OLD", [open(0, 10)]), fromMs: 0, toMs: 1000 },
      { rates: tariff("NEW", [open(0, 20)]), fromMs: 1000, toMs: Number.POSITIVE_INFINITY },
    ];
    const stitched = stitchAgreements(agreements, "Actual");
    expect(rateAt(stitched.unitRates, 500)?.pencePerUnitIncVat).toBe(10);
    expect(rateAt(stitched.unitRates, 1000)?.pencePerUnitIncVat).toBe(20);
    expect(rateAt(stitched.unitRates, 999)?.pencePerUnitIncVat).toBe(10);
    expect(stitched.productCode).toBe("OLD+NEW");
  });

  it("leaves gaps between non-adjacent agreements unpriced", () => {
    const agreements: AgreementRates[] = [
      { rates: tariff("A", [open(0, 10)]), fromMs: 0, toMs: 1000 },
      { rates: tariff("B", [open(0, 20)]), fromMs: 2000, toMs: 3000 },
    ];
    const stitched = stitchAgreements(agreements, "Actual");
    expect(rateAt(stitched.unitRates, 1500)).toBeUndefined();
    expect(rateAt(stitched.unitRates, 2500)?.pencePerUnitIncVat).toBe(20);
  });

  it("drops rate intervals wholly outside the agreement window", () => {
    const rates = [
      { validFromMs: 0, validToMs: 100, pencePerUnitIncVat: 5 },
      { validFromMs: 100, validToMs: 200, pencePerUnitIncVat: 7 },
    ];
    const stitched = stitchAgreements([{ rates: tariff("A", rates), fromMs: 150, toMs: 400 }], "Actual");
    expect(stitched.unitRates).toEqual([{ validFromMs: 150, validToMs: 200, pencePerUnitIncVat: 7 }]);
  });

  it("throws on an empty agreement list", () => {
    expect(() => stitchAgreements([], "Actual")).toThrow();
  });
});
