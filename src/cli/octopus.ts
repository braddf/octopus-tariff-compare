/**
 * Octopus API client for the CLI. Node 20+ native fetch, zero dependencies.
 *
 * - Basic auth (API key as username) is only needed for consumption endpoints;
 *   product/rate endpoints are public.
 * - Every GET is cached to disk as raw JSON so re-runs are instant and we
 *   don't hammer the API. Delete the cache dir to refresh.
 * - All timestamps normalised to epoch ms at this boundary.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { ConsumptionReading, Fuel, RateInterval, TariffRates } from "../core/types.ts";

const BASE = "https://api.octopus.energy/v1";

export interface ClientOptions {
  apiKey: string;
  cacheDir: string;
  /** Skip cache for URLs containing these substrings (e.g. current-period data). */
  verbose?: boolean;
}

interface Paginated<T> {
  count: number;
  next: string | null;
  previous: string | null;
  results: T[];
}

export class OctopusClient {
  constructor(private readonly opts: ClientOptions) {
    mkdirSync(opts.cacheDir, { recursive: true });
  }

  private cachePath(url: string): string {
    const hash = createHash("sha256").update(url).digest("hex").slice(0, 24);
    return join(this.opts.cacheDir, `${hash}.json`);
  }

  private async getJson<T>(url: string, auth: boolean): Promise<T> {
    const path = this.cachePath(url);
    if (existsSync(path)) {
      return JSON.parse(readFileSync(path, "utf8")) as T;
    }
    if (this.opts.verbose) console.error(`GET ${url}`);
    const headers: Record<string, string> = {};
    if (auth) {
      headers.Authorization = `Basic ${Buffer.from(`${this.opts.apiKey}:`).toString("base64")}`;
    }
    const res = await fetch(url, { headers });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Octopus API ${res.status} for ${url}: ${body.slice(0, 300)}`);
    }
    const data = (await res.json()) as T;
    writeFileSync(path, JSON.stringify(data));
    return data;
  }

  /** Follow `next` links until exhausted. */
  private async getAllPages<T>(firstUrl: string, auth: boolean): Promise<T[]> {
    const out: T[] = [];
    let url: string | null = firstUrl;
    while (url) {
      const page: Paginated<T> = await this.getJson<Paginated<T>>(url, auth);
      out.push(...page.results);
      url = page.next;
    }
    return out;
  }

  // ---------------------------------------------------------------- products

  async listProducts(): Promise<ProductSummary[]> {
    return this.getAllPages<ProductSummary>(`${BASE}/products/?page_size=100`, false);
  }

  // ----------------------------------------------------------------- account

  /** Account details, including the agreement history per meter point. */
  async account(accountNumber: string): Promise<Account> {
    return this.getJson<Account>(`${BASE}/accounts/${accountNumber}/`, true);
  }

  // ------------------------------------------------------------- consumption

  async electricityConsumption(
    mpan: string,
    serial: string,
    periodFromIso: string,
    periodToIso: string,
  ): Promise<ConsumptionReading[]> {
    const url =
      `${BASE}/electricity-meter-points/${mpan}/meters/${serial}/consumption/` +
      `?page_size=25000&order_by=period&period_from=${periodFromIso}&period_to=${periodToIso}`;
    const rows = await this.getAllPages<ApiConsumptionRow>(url, true);
    return rows.map(toReading);
  }

  /**
   * Gas consumption. SMETS2 meters report m³; SMETS1 report kWh.
   * Conversion (Ofgem formula): kWh = m³ × 1.02264 × CV ÷ 3.6
   */
  async gasConsumption(
    mprn: string,
    serial: string,
    periodFromIso: string,
    periodToIso: string,
    units: "kwh" | "m3",
    calorificValue: number,
  ): Promise<ConsumptionReading[]> {
    const url =
      `${BASE}/gas-meter-points/${mprn}/meters/${serial}/consumption/` +
      `?page_size=25000&order_by=period&period_from=${periodFromIso}&period_to=${periodToIso}`;
    const rows = await this.getAllPages<ApiConsumptionRow>(url, true);
    const factor = units === "m3" ? (1.02264 * calorificValue) / 3.6 : 1;
    return rows.map((r) => {
      const reading = toReading(r);
      return { ...reading, kwh: reading.kwh * factor };
    });
  }

  // ------------------------------------------------------------------- rates

  /**
   * Full unit-rate + standing-charge history for one product/fuel/region.
   * Region is the single GSP letter (A–P), e.g. "K" for South Wales.
   */
  async tariffRates(
    productCode: string,
    fuel: Fuel,
    region: string,
    periodFromIso: string,
    periodToIso: string,
    displayName?: string,
  ): Promise<TariffRates> {
    const prefix = fuel === "electricity" ? "E-1R" : "G-1R";
    const fuelPath = fuel === "electricity" ? "electricity-tariffs" : "gas-tariffs";
    const tariffCode = `${prefix}-${productCode}-${region}`;
    const range = `period_from=${periodFromIso}&period_to=${periodToIso}&page_size=1500`;

    const unitUrl = `${BASE}/products/${productCode}/${fuelPath}/${tariffCode}/standard-unit-rates/?${range}`;
    const scUrl = `${BASE}/products/${productCode}/${fuelPath}/${tariffCode}/standing-charges/?${range}`;

    const [unitRows, scRows] = await Promise.all([
      this.getAllPages<ApiRateRow>(unitUrl, false),
      this.getAllPages<ApiRateRow>(scUrl, false),
    ]);

    return {
      productCode,
      tariffCode,
      fuel,
      displayName: displayName ?? productCode,
      unitRates: toIntervals(unitRows),
      standingCharges: toIntervals(scRows),
    };
  }

  /**
   * Rates for an exact tariff code (e.g. from an account agreement), where
   * the product code and region are embedded in the code itself.
   * Only single-rate (E-1R/G-1R) codes are supported — dual-rate (E-2R,
   * Economy 7) tariffs use different rate endpoints.
   */
  async tariffRatesByCode(
    tariffCode: string,
    periodFromIso: string,
    periodToIso: string,
    displayName?: string,
  ): Promise<TariffRates> {
    const parsed = parseTariffCode(tariffCode);
    if (!parsed) throw new Error(`Cannot parse tariff code ${tariffCode}`);
    if (parsed.rateCount !== 1) {
      throw new Error(`Dual-rate tariff ${tariffCode} not supported (Economy 7 style)`);
    }
    const fuelPath = parsed.fuel === "electricity" ? "electricity-tariffs" : "gas-tariffs";
    const range = `period_from=${periodFromIso}&period_to=${periodToIso}&page_size=1500`;

    const unitUrl = `${BASE}/products/${parsed.productCode}/${fuelPath}/${tariffCode}/standard-unit-rates/?${range}`;
    const scUrl = `${BASE}/products/${parsed.productCode}/${fuelPath}/${tariffCode}/standing-charges/?${range}`;

    const [unitRows, scRows] = await Promise.all([
      this.getAllPages<ApiRateRow>(unitUrl, false),
      this.getAllPages<ApiRateRow>(scUrl, false),
    ]);

    return {
      productCode: parsed.productCode,
      tariffCode,
      fuel: parsed.fuel,
      displayName: displayName ?? parsed.productCode,
      unitRates: toIntervals(unitRows),
      standingCharges: toIntervals(scRows),
    };
  }

  /** Resolve GSP region letter from a postcode (public endpoint). */
  async regionForPostcode(postcode: string): Promise<string> {
    const url = `${BASE}/industry/grid-supply-points/?postcode=${encodeURIComponent(postcode)}`;
    const page = await this.getJson<Paginated<{ group_id: string }>>(url, false);
    const first = page.results[0];
    if (!first) throw new Error(`No GSP region found for postcode ${postcode}`);
    return first.group_id.replace(/^_/, ""); // "_K" → "K"
  }
}

/**
 * Split a full tariff code like "E-1R-VAR-22-11-01-K" into its parts.
 * Returns undefined for codes that don't match the standard shape.
 */
export function parseTariffCode(
  tariffCode: string,
): { fuel: Fuel; rateCount: number; productCode: string; region: string } | undefined {
  const m = /^([EG])-(\d+)R-(.+)-([A-P])$/.exec(tariffCode);
  if (!m) return undefined;
  return {
    fuel: m[1] === "E" ? "electricity" : "gas",
    rateCount: Number(m[2]),
    productCode: m[3]!,
    region: m[4]!,
  };
}

// ------------------------------------------------------------------ raw types

interface ApiConsumptionRow {
  consumption: number;
  interval_start: string;
  interval_end: string;
}

interface ApiRateRow {
  value_inc_vat: number;
  valid_from: string | null;
  valid_to: string | null;
  /** SVT-style products return each period twice: DIRECT_DEBIT + NON_DIRECT_DEBIT. */
  payment_method?: string | null;
}

/** One tariff agreement on a meter point (what you were actually on, when). */
export interface AccountAgreement {
  tariff_code: string;
  valid_from: string;
  /** null = still active. */
  valid_to: string | null;
}

export interface MeterRegister {
  identifier: string;
  rate: string;
  is_settlement_register: boolean;
}

/**
 * A physical meter on a meter point. A point can carry several after an
 * exchange — query consumption per serial and keep the ones returning data.
 */
export interface Meter {
  serial_number: string;
  registers?: MeterRegister[];
}

export interface ElectricityMeterPoint {
  mpan: string;
  is_export?: boolean;
  meters?: Meter[];
  agreements: AccountAgreement[];
}

export interface GasMeterPoint {
  mprn: string;
  meters?: Meter[];
  agreements: AccountAgreement[];
}

export interface AccountProperty {
  id?: number;
  address_line_1?: string;
  address_line_2?: string;
  town?: string;
  postcode?: string;
  moved_in_at?: string | null;
  moved_out_at?: string | null;
  electricity_meter_points?: ElectricityMeterPoint[];
  gas_meter_points?: GasMeterPoint[];
}

export interface Account {
  number: string;
  properties: AccountProperty[];
}

const GRAPHQL = "https://api.octopus.energy/v1/graphql/";

/** Exchange the API key for a short-lived Kraken token (GraphQL auth). */
async function obtainKrakenToken(apiKey: string): Promise<string> {
  const tokenRes = await fetch(GRAPHQL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      query: "mutation($k:String!){obtainKrakenToken(input:{APIKey:$k}){token}}",
      variables: { k: apiKey },
    }),
  });
  if (!tokenRes.ok) throw new Error(`obtainKrakenToken failed: HTTP ${tokenRes.status}`);
  const tokenBody = (await tokenRes.json()) as {
    data?: { obtainKrakenToken?: { token?: string } };
    errors?: Array<{ message: string }>;
  };
  const token = tokenBody.data?.obtainKrakenToken?.token;
  if (!token) {
    throw new Error(`obtainKrakenToken returned no token: ${tokenBody.errors?.[0]?.message ?? "unknown error"}`);
  }
  return token;
}

/**
 * Enumerate the account numbers an API key can see. There is no REST list
 * endpoint (`GET /v1/accounts/` 403s even with a valid key), so this goes
 * through GraphQL: exchange the key for a Kraken token, then query the
 * viewer's accounts. Same host as everything else; never cached (the token
 * is short-lived and the call is cheap).
 */
export async function enumerateAccounts(
  apiKey: string,
): Promise<Array<{ number: string; brand?: string; status?: string }>> {
  const token = await obtainKrakenToken(apiKey);
  const accountsRes = await fetch(GRAPHQL, {
    method: "POST",
    // The bare token, no "Bearer " prefix (verified against the live API).
    headers: { "Content-Type": "application/json", Authorization: token },
    body: JSON.stringify({ query: "{viewer{accounts{number brand status}}}" }),
  });
  if (!accountsRes.ok) throw new Error(`viewer.accounts query failed: HTTP ${accountsRes.status}`);
  const accountsBody = (await accountsRes.json()) as {
    data?: { viewer?: { accounts?: Array<{ number: string; brand?: string; status?: string }> } };
    errors?: Array<{ message: string }>;
  };
  const accounts = accountsBody.data?.viewer?.accounts;
  if (!accounts) {
    throw new Error(`viewer.accounts returned nothing: ${accountsBody.errors?.[0]?.message ?? "unknown error"}`);
  }
  return accounts;
}

// ------------------------------------------------- GraphQL account fallback

/**
 * GraphQL account shapes: camelCase, unlike the REST snake_case above.
 * Map to the REST types with accountFromGraphQL (sitemodel.ts) before use.
 */
export interface GraphQLAgreement {
  validFrom: string;
  validTo: string | null;
  tariff: { tariffCode?: string } | null;
}

export interface GraphQLElectricityMeterPoint {
  mpan: string;
  meters: Array<{ serialNumber: string }> | null;
  agreements: GraphQLAgreement[] | null;
}

export interface GraphQLProperty {
  address: string | null;
  postcode: string | null;
  electricityMeterPoints: GraphQLElectricityMeterPoint[] | null;
}

const ACCOUNT_QUERY =
  "query($n:String!){account(accountNumber:$n){properties{address postcode " +
  "electricityMeterPoints{mpan meters{serialNumber} " +
  "agreements(includeInactive:true){validFrom validTo tariff{... on TariffType{tariffCode}}}}}}}";

/**
 * Account details via GraphQL, for accounts whose REST endpoint is broken
 * (A-ACF57023 500s, likely over a half-registered export MPAN). Never cached,
 * like enumerateAccounts.
 */
export async function fetchAccountGraphQL(apiKey: string, accountNumber: string): Promise<GraphQLProperty[]> {
  const token = await obtainKrakenToken(apiKey);
  const res = await fetch(GRAPHQL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: token },
    body: JSON.stringify({ query: ACCOUNT_QUERY, variables: { n: accountNumber } }),
  });
  if (!res.ok) throw new Error(`GraphQL account query failed: HTTP ${res.status}`);
  const body = (await res.json()) as {
    data?: { account?: { properties?: GraphQLProperty[] } };
    errors?: Array<{ message: string }>;
  };
  const properties = body.data?.account?.properties;
  if (!properties) {
    throw new Error(`GraphQL account query returned nothing: ${body.errors?.[0]?.message ?? "unknown error"}`);
  }
  return properties;
}

export interface ProductSummary {
  code: string;
  full_name: string;
  display_name: string;
  brand: string;
  is_variable: boolean;
  is_green: boolean;
  is_tracker: boolean;
  is_prepay: boolean;
  is_business: boolean;
  is_restricted: boolean;
  available_from: string | null;
  available_to: string | null;
  direction?: string;
}

function toReading(r: ApiConsumptionRow): ConsumptionReading {
  return {
    startMs: Date.parse(r.interval_start),
    endMs: Date.parse(r.interval_end),
    kwh: r.consumption,
  };
}

function toIntervals(rows: ApiRateRow[]): RateInterval[] {
  return rows
    .filter((r) => r.payment_method == null || r.payment_method === "DIRECT_DEBIT")
    .map((r) => ({
      validFromMs: r.valid_from ? Date.parse(r.valid_from) : 0,
      validToMs: r.valid_to ? Date.parse(r.valid_to) : Number.POSITIVE_INFINITY,
      pencePerUnitIncVat: r.value_inc_vat,
    }))
    .sort((a, b) => a.validFromMs - b.validFromMs);
}
