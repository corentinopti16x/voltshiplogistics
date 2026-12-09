export type ShippingChannel =
  | "standard"
  | "electronics_battery"
  | "cosmetics"
  | "liquid_perfume"
  | "magnetic"
  | "sensitive_other";

export type RateCell = {
  gridVersion: string;
  carrier: string;
  destination: string;
  channel: ShippingChannel;
  weightMinG: number;
  weightMaxG: number;
  price: number;
  deliveryRange?: string | null;
  /** Carrier service line (e.g. "YunExpress CHC"); null for legacy cells. */
  lineName?: string | null;
  /**
   * INTERNAL — raw carrier cost of the bracket in RMB (null for cells imported before
   * the assistant). Never copied into `CogsBreakdown`, so it never reaches a client view.
   */
  carrierCostRmb?: number | null;
  /** INTERNAL — false when the EU parcel tax was added on top of the carrier price. */
  taxIncluded?: boolean | null;
  /** The line ships under the client's IOSS number (informational, not a cost). */
  iossRequired?: boolean | null;
  /**
   * Gram-exact grids: client price and INTERNAL carrier cost for every gram of the bracket
   * (index 0 = weightMinG). The parcel is then billed at its exact billed weight; without
   * them the bracket's flat `price` / `carrierCostRmb` apply.
   */
  gramPrices?: number[] | null;
  gramCostsRmb?: number[] | null;
};

/** The cell priced at an exact billed weight (gram-exact grids), else the cell unchanged. */
export function cellAtWeight(cell: RateCell, billedG: number): RateCell {
  const index = Math.round(billedG) - cell.weightMinG;
  const price = cell.gramPrices?.[index];
  const cost = cell.gramCostsRmb?.[index];
  if ((price == null || !Number.isFinite(price)) && (cost == null || !Number.isFinite(cost))) return cell;
  return {
    ...cell,
    price: price != null && Number.isFinite(price) ? price : cell.price,
    carrierCostRmb: cost != null && Number.isFinite(cost) ? cost : cell.carrierCostRmb,
  };
}

/** Product dimensions in cm (quote_json length_cm / width_cm / height_cm). */
export type ParcelDimensionsCm = { length_cm: number; width_cm: number; height_cm: number };

/** Volumetric divisor per carrier (cm³ → kg); `default` for carriers not listed. */
export type VolumetricDivisors = Record<string, number>;

export const DEFAULT_VOLUMETRIC_DIVISORS: VolumetricDivisors = { Huahan: 6000, default: 8000 };

/** USA lines bill at least 50 g. */
export const US_MIN_BILLABLE_G = 50;

export function volumetricDivisorFor(carrier: string, divisors: VolumetricDivisors = DEFAULT_VOLUMETRIC_DIVISORS) {
  const value = divisors[carrier] ?? divisors.default ?? DEFAULT_VOLUMETRIC_DIVISORS.default;
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_VOLUMETRIC_DIVISORS.default;
}

export function parseParcelDimensions(raw: unknown): ParcelDimensionsCm | null {
  if (!raw || typeof raw !== "object") return null;
  const source = raw as Record<string, unknown>;
  const read = (key: string) => {
    const value = Number(source[key]);
    return Number.isFinite(value) && value > 0 ? value : null;
  };
  const length_cm = read("length_cm");
  const width_cm = read("width_cm");
  const height_cm = read("height_cm");
  if (length_cm == null || width_cm == null || height_cm == null) return null;
  return { length_cm, width_cm, height_cm };
}

/**
 * Volumetric weight in grams of `quantity` units: n × L×W×H (cm³) / divisor × 1000.
 * The volume of n units is approximated as n × unit volume. Null without dimensions.
 */
export function volumetricWeightG(
  dimensions: ParcelDimensionsCm | null | undefined,
  quantity: number,
  divisor: number,
): number | null {
  if (!dimensions) return null;
  const volume = dimensions.length_cm * dimensions.width_cm * dimensions.height_cm * quantity;
  if (!Number.isFinite(volume) || volume <= 0) return null;
  return Math.round((volume / divisor) * 1000);
}

export type BilledWeightInput = {
  /** Actual parcel weight in grams (quantity × unit weight). */
  actualG: number;
  quantity?: number | null;
  dimensionsCm?: ParcelDimensionsCm | null;
  carrier: string;
  destination: string;
  volumetricDivisors?: VolumetricDivisors | null;
  /**
   * Weight the carrier really bills for this parcel, entered by hand by Voltship (parcel
   * that ships « au volume »). When set it replaces the computed weight (USA minimum kept).
   */
  overrideG?: number | null;
};

/**
 * Billed weight = max(actual, volumetric) for the carrier's divisor (Huahan 6000, others
 * 8000), at least 50 g for the USA. Actual weight when dimensions are unknown.
 */
export function billedWeightG(input: BilledWeightInput) {
  const manual = validOverride(input.overrideG);
  if (manual != null) {
    const billed = normalizeDestination(input.destination) === "US" ? Math.max(manual, US_MIN_BILLABLE_G) : manual;
    return Math.round(billed);
  }
  const divisor = volumetricDivisorFor(input.carrier, input.volumetricDivisors ?? DEFAULT_VOLUMETRIC_DIVISORS);
  const volumetric = volumetricWeightG(input.dimensionsCm, input.quantity ?? 1, divisor) ?? 0;
  let billed = Math.max(input.actualG, volumetric);
  if (normalizeDestination(input.destination) === "US") billed = Math.max(billed, US_MIN_BILLABLE_G);
  return Math.round(billed);
}

/** A hand-entered billed weight (grams > 0), else null. */
function validOverride(raw: number | null | undefined) {
  const value = Number(raw);
  return raw != null && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Billed weights entered by hand per quantity (« colis au volume »): quantity → grams.
 * Set on the product sheet when the carrier bills a parcel of n units above its weight.
 */
export type BilledWeightOverrides = Record<number, number>;

/** Hand-entered billed weight for `quantity` units, or null (computed weight). */
export function billedWeightOverrideFor(overrides: BilledWeightOverrides | null | undefined, quantity: number) {
  return validOverride(overrides?.[quantity]);
}

/** Packaging added once per parcel (mailer bag, filler, label) for a small parcel. */
export const DEFAULT_PACKAGING_WEIGHT_G = 20;

/** Packaging weight by parcel contents: up to `upToG` grams of contents → `weightG` of packaging. */
export type PackagingStep = { upToG: number | null; weightG: number };

/** Small parcels 20 g, then bigger mailers / cartons (Tarification → Emballage). */
export const DEFAULT_PACKAGING_LADDER: PackagingStep[] = [
  { upToG: 200, weightG: 20 },
  { upToG: 500, weightG: 25 },
  { upToG: 1000, weightG: 30 },
  { upToG: null, weightG: 35 },
];

/** Packaging weight for a parcel whose contents (products + boxes) weigh `contentG`. */
export function packagingWeightFor(contentG: number, ladder: PackagingStep[] | null | undefined) {
  if (!ladder || ladder.length === 0) return 0;
  const step = ladder.find((entry) => entry.upToG == null || contentG <= entry.upToG) ?? ladder[ladder.length - 1];
  return Math.max(0, step.weightG);
}

export type ParcelExtras = {
  boxWeightG?: number | null;
  /** Packaging fixed for this product (grams); null/absent = from the ladder. */
  packagingWeightG?: number | null;
  packagingLadder?: PackagingStep[] | null;
};

/** Contents and packaging of a parcel of `quantity` units: n × (unit + box), packaging once. */
export function parcelParts(unitWeightG: number, quantity: number, extras: ParcelExtras = {}) {
  const box = Math.max(0, Number(extras.boxWeightG) || 0);
  const contentG = (unitWeightG + box) * quantity;
  const fixed = extras.packagingWeightG;
  const packagingG =
    fixed != null && Number.isFinite(Number(fixed)) ? Math.max(0, Number(fixed)) : packagingWeightFor(contentG, extras.packagingLadder);
  return { contentG, packagingG, totalG: contentG + packagingG };
}

/**
 * Actual parcel weight: n × (unit weight + box weight) + packaging once per parcel.
 * The box (when the product ships in a bought box) is per unit; the packaging is per order
 * and grows with the parcel (ladder) unless the product has its own.
 */
export function parcelWeightG(unitWeightG: number, quantity: number, extras: ParcelExtras = {}) {
  return parcelParts(unitWeightG, quantity, extras).totalG;
}

/** A carrier service line: carrier + line name (null line for legacy single-line grids). */
export type CarrierLineRef = { carrier: string; lineName: string | null };

/** Why a rate cell was picked: the client's chosen line, the cheapest, or the cheapest because the chosen line has no bracket at this weight. */
export type SelectionReason = "preferred" | "cheapest" | "fallback_preferred_unavailable";

/** "Carrier|Line" key used by the admin rules (blocked / forced lines). */
export function lineKey(carrier: string, lineName: string | null | undefined) {
  return `${carrier}|${lineName ?? ""}`;
}

export function sameLine(a: CarrierLineRef | null | undefined, b: CarrierLineRef | null | undefined) {
  if (!a || !b) return false;
  return a.carrier === b.carrier && (a.lineName ?? "") === (b.lineName ?? "");
}

/** Extra handling above the 1-unit fee, by parcel size (see PricingSettings). */
export type HandlingLadder = { step2: number; step3: number; extraUnit: number };

export const FLAT_HANDLING: HandlingLadder = { step2: 0, step3: 0, extraUnit: 0 };

export const DEFAULT_HANDLING_LADDER: HandlingLadder = { step2: 0.15, step3: 0.3, extraUnit: 0.15 };

/** Handling for a parcel of `quantity` units: base fee + 0,15 € per extra unit by default (1 → 1,15 → 1,30 → 1,45 €). */
export function handlingForQuantity(base: number, quantity: number, ladder?: HandlingLadder | null) {
  const fee = Math.max(0, base);
  const q = Math.max(1, Math.floor(quantity || 1));
  const l = ladder ?? DEFAULT_HANDLING_LADDER;
  if (q === 1 || fee === 0) return money(fee);
  if (q === 2) return money(fee + Math.max(0, l.step2));
  return money(fee + Math.max(0, l.step3) + (q - 3) * Math.max(0, l.extraUnit));
}

export type PricingInput = {
  clientPrice: number;
  weightG: number;
  channel: ShippingChannel;
  destination: string;
  cells: RateCell[];
  handlingFee?: number | null;
  commissionPct?: number | null;
  logisticsDiscountPct?: number | null;
  preferredCarrier?: string | null;
  /**
   * Units in the parcel (default 1). The product component and its commission scale
   * with the quantity, the rate cell is picked for the parcel weight
   * (quantity × unit weight) and the handling fee is charged once per order.
   */
  quantity?: number | null;
  /** Unit dimensions (cm) → volumetric weight; billed weight = max(actual, volumetric). */
  dimensionsCm?: ParcelDimensionsCm | null;
  volumetricDivisors?: VolumetricDivisors | null;
  /** Line chosen by the client (or forced by Voltship) for this market; null/absent = cheapest. */
  carrierPreference?: CarrierLineRef | null;
  /** When set, only these lines (`lineKey`) may be picked — admin "Autorisée" rules. */
  allowedLines?: Set<string> | null;
  /** Handling grows with the parcel size (default +0,15 € per extra unit). */
  handlingLadder?: HandlingLadder | null;
  /** False = fixed handling per parcel (Platinium / Gold); default true. */
  handlingGrows?: boolean | null;
  /**
   * The battery is built into the product (rechargeable device). Lines reserved to built-in
   * batteries (Huahan 内电) are only offered then; otherwise they are never picked.
   */
  batteryInternal?: boolean | null;
  /**
   * RMB per EUR of the carrier cost: with the cell's internal carrier cost, the palier
   * discount never takes the client transport below what the carrier costs Voltship.
   */
  fxRmbPerEur?: number | null;
  /** Packaging fixed for this product, once per parcel (grams); null = from `packagingLadder`. */
  packagingWeightG?: number | null;
  /** Packaging weight by parcel contents (20 g small parcel, more for bigger ones). */
  packagingLadder?: PackagingStep[] | null;
  /**
   * Carriers allowed for the automatic (cheapest) choice on this market; null/empty = all.
   * A chosen or forced line is not limited by it. When none of them can ship the parcel,
   * the cheapest of all lines is used.
   */
  autoCarriers?: string[] | null;
  /**
   * Box the product ships in (€ per unit sold), when it needs one: billed as packaging,
   * on its own line, without commission. 0/absent = no box.
   */
  boxPrice?: number | null;
  /** Weight of that box (grams per unit sold). */
  boxWeightG?: number | null;
  /**
   * Billed weight entered by hand per quantity (parcel shipped « au volume »). For a
   * quantity listed here the line and the transport are priced at that weight.
   */
  billedWeightByQty?: BilledWeightOverrides | null;
  /** Billed weight forced for this parcel (set internally from `billedWeightByQty`). */
  billedWeightOverrideG?: number | null;
};

export type CogsBreakdown = {
  gridVersion: string;
  carrier: string;
  destination: string;
  channel: ShippingChannel;
  /** Units in the parcel (1 for a single-unit quote). */
  quantity: number;
  /** Actual parcel weight: quantity × (unit weight + box) + packaging. */
  weightG: number;
  /** Weight the carrier bills: max(actual, volumetric), USA ≥ 50 g. Equals weightG without dimensions. */
  billedWeightG: number;
  /** True when `billedWeightG` was entered by hand (parcel shipped « au volume »). */
  billedWeightManual?: boolean;
  /** Volumetric weight for the chosen carrier, null without dimensions. */
  volumetricWeightG: number | null;
  /** The chosen line ships under the client's IOSS number (informational). */
  iossRequired: boolean;
  /** Unit product price (negotiated factory price). */
  clientPrice: number;
  /** Product component for the whole order: clientPrice × quantity. */
  product: number;
  /** Packaging boxes for the whole order (box price × quantity), no commission; 0 without box. */
  box?: number;
  /** Packaging weight included in `weightG` (once per parcel). */
  packagingWeightG?: number;
  /** Products (+ boxes) in the parcel, without packaging: `weightG` = contents + packaging. */
  contentWeightG?: number;
  shippingBase: number;
  shipping: number;
  handling: number;
  commission: number;
  discount: number;
  /** COGS for the whole order (all `quantity` units). */
  cogs: number;
  /** COGS per unit: cogs / quantity. */
  cogsPerUnit: number;
  deliveryRange: string | null;
  /** Carrier service line of the rate cell used (null for legacy grids). */
  lineName: string | null;
  /** Weight bracket of the rate cell used, e.g. 251–300 g. */
  weightMinG: number;
  weightMaxG: number;
  /** How the line was selected (preferred / cheapest / fallback). */
  selectionReason: SelectionReason;
  /** Total fixed by hand for this product / market / quantity (price promised to the client). */
  announced?: boolean;
};

export type AcceptedQuoteSnapshot = CogsBreakdown & {
  acceptedAt: string;
};

function money(value: number) {
  return Math.round((value + Number.EPSILON) * 10_000) / 10_000;
}

function validNumber(value: number) {
  return Number.isFinite(value) && value >= 0;
}

const countryAliases: Record<string, string> = {
  france: "FR",
  india: "IN",
  germany: "DE",
  italy: "IT",
  spain: "ES",
  "united kingdom": "GB",
  uk: "GB",
  "united states": "US",
  usa: "US",
};

export function normalizeDestination(value: string, fallback = "FR") {
  const first = value.split(",")[0]?.trim().toLowerCase() ?? "";
  if (/^[a-z]{2}$/i.test(first)) return first.toUpperCase();
  return countryAliases[first] ?? fallback;
}

/**
 * Cheapest cell for the parcel. `weightG` is the actual parcel weight; when
 * `dimensionsCm` is given each carrier is matched on ITS billed weight (volumetric
 * divisor per carrier), so a bulky parcel may fall into a heavier bracket for one
 * carrier and not another. Same price → narrowest bracket wins.
 */
export type RateCellQuery = CellQuery;

type CellQuery = Pick<
  PricingInput,
  | "weightG"
  | "channel"
  | "destination"
  | "preferredCarrier"
  | "quantity"
  | "dimensionsCm"
  | "volumetricDivisors"
  | "carrierPreference"
  | "allowedLines"
  | "batteryInternal"
  | "autoCarriers"
  | "billedWeightOverrideG"
>;

/** quote_json.battery_internal — ticked on the sourcer sheet (« Batterie intégrée »). */
export function hasInternalBattery(quoteJson: Record<string, unknown> | null | undefined) {
  return quoteJson?.battery_internal === true;
}

/** Line reserved to products with a built-in battery (Huahan 智尚选-内电 to the USA). */
export function isInternalBatteryOnlyLine(cell: Pick<RateCell, "lineName">) {
  return /内电/.test(cell.lineName ?? "");
}

function matchingCells(cells: RateCell[], input: CellQuery) {
  const destination = normalizeDestination(input.destination);
  const billed = (carrier: string) =>
    billedWeightG({
      actualG: input.weightG,
      quantity: input.quantity ?? 1,
      dimensionsCm: input.dimensionsCm,
      carrier,
      destination,
      volumetricDivisors: input.volumetricDivisors,
      overrideG: input.billedWeightOverrideG,
    });
  const matches: RateCell[] = [];
  for (const cell of cells) {
    if (cell.destination.trim().toUpperCase() !== destination || cell.channel !== gridChannel(input.channel)) continue;
    if (input.preferredCarrier && cell.carrier !== input.preferredCarrier) continue;
    if (input.allowedLines && !input.allowedLines.has(lineKey(cell.carrier, cell.lineName))) continue;
    if (input.batteryInternal !== true && isInternalBatteryOnlyLine(cell)) continue;
    const weight = billed(cell.carrier);
    if (weight < cell.weightMinG || weight > cell.weightMaxG) continue;
    // Priced at the exact billed gram when the grid carries per-gram prices.
    matches.push(cellAtWeight(cell, weight));
  }
  return matches.sort(byPriceThenNarrowest);
}

/**
 * Every cell that can ship the parcel at its billed weight (same destination / channel /
 * blocked-line / built-in-battery rules as `findRateCell`), priced at the exact gram,
 * cheapest first. Used by the line routing (postcode coverage + carrier cost).
 */
export function rateCellsAt(cells: RateCell[], input: RateCellQuery) {
  return matchingCells(cells, input);
}

function byPriceThenNarrowest(a: RateCell, b: RateCell) {
  if (a.price !== b.price) return a.price - b.price;
  return a.weightMaxG - a.weightMinG - (b.weightMaxG - b.weightMinG);
}

/**
 * Cheapest cell (plus why it was picked). With `carrierPreference` the preferred line
 * wins when it has a bracket at this weight and is allowed; otherwise the cheapest allowed
 * line is used and the reason says the preferred line was unavailable. Blocked lines
 * (`allowedLines`) are never picked.
 */
export function selectRateCell(
  cells: RateCell[],
  input: CellQuery,
): { cell: RateCell; reason: SelectionReason } | null {
  const matches = matchingCells(cells, input);
  if (matches.length === 0) return null;
  const preference = input.carrierPreference ?? null;
  // Automatic choice: cheapest among the market's auto carriers when one of them can ship.
  const auto = new Set((input.autoCarriers ?? []).map((carrier) => carrier.toLowerCase()));
  const cheapest = (auto.size > 0 ? matches.find((cell) => auto.has(cell.carrier.toLowerCase())) : null) ?? matches[0];
  if (preference) {
    const preferred = matches.find((cell) =>
      sameLine({ carrier: cell.carrier, lineName: cell.lineName ?? null }, preference),
    );
    if (preferred) return { cell: preferred, reason: "preferred" };
    return { cell: cheapest, reason: "fallback_preferred_unavailable" };
  }
  return { cell: cheapest, reason: "cheapest" };
}

export function findRateCell(cells: RateCell[], input: CellQuery) {
  return selectRateCell(cells, input)?.cell ?? null;
}

export type RateOption = CarrierLineRef & {
  price: number;
  deliveryRange: string | null;
  iossRequired: boolean;
  weightMinG: number;
  weightMaxG: number;
  /** Billed weight for this carrier (volumetric divisor per carrier). */
  billedWeightG: number;
};

/**
 * Every line that can ship the parcel (one entry per carrier + line, the cheapest/narrowest
 * bracket of each), sorted by price. Same weight / channel / destination rules as
 * `findRateCell`; blocked lines (`allowedLines`) are left out.
 */
export function listRateOptions(cells: RateCell[], input: CellQuery): RateOption[] {
  const destination = normalizeDestination(input.destination);
  const byLine = new Map<string, RateCell>();
  for (const cell of matchingCells(cells, input)) {
    const key = lineKey(cell.carrier, cell.lineName);
    if (!byLine.has(key)) byLine.set(key, cell);
  }
  return [...byLine.values()].map((cell) => ({
    carrier: cell.carrier,
    lineName: cell.lineName ?? null,
    price: money(cell.price),
    deliveryRange: cell.deliveryRange ?? null,
    iossRequired: cell.iossRequired === true,
    weightMinG: cell.weightMinG,
    weightMaxG: cell.weightMaxG,
    billedWeightG: billedWeightG({
      actualG: input.weightG,
      quantity: input.quantity ?? 1,
      dimensionsCm: input.dimensionsCm,
      carrier: cell.carrier,
      destination,
      volumetricDivisors: input.volumetricDivisors,
      overrideG: input.billedWeightOverrideG,
    }),
  }));
}

export function calculateCogs(input: PricingInput): CogsBreakdown | null {
  const quantity = input.quantity ?? 1;
  if (
    !validNumber(input.clientPrice) ||
    !Number.isFinite(input.weightG) ||
    input.weightG <= 0 ||
    !Number.isInteger(quantity) ||
    quantity < 1
  ) {
    return null;
  }

  // One parcel for the whole order: the rate bracket is picked for n × (unit + box) + packaging.
  const parts = parcelParts(input.weightG, quantity, {
    boxWeightG: input.boxWeightG,
    packagingWeightG: input.packagingWeightG,
    packagingLadder: input.packagingLadder,
  });
  const packagingWeightG = parts.packagingG;
  const parcelWeight = parts.totalG;
  // Billed weight entered by hand for this quantity (« colis au volume ») wins over the computed one.
  const manualG = input.billedWeightOverrideG ?? billedWeightOverrideFor(input.billedWeightByQty, quantity);
  const selected = selectRateCell(input.cells, { ...input, weightG: parcelWeight, quantity, billedWeightOverrideG: manualG });
  if (!selected) return null;
  const { cell } = selected;
  const billed = billedWeightG({
    actualG: parcelWeight,
    quantity,
    dimensionsCm: input.dimensionsCm,
    carrier: cell.carrier,
    destination: cell.destination,
    volumetricDivisors: input.volumetricDivisors,
    overrideG: manualG,
  });
  const volumetric = volumetricWeightG(
    input.dimensionsCm,
    quantity,
    volumetricDivisorFor(cell.carrier, input.volumetricDivisors ?? DEFAULT_VOLUMETRIC_DIVISORS),
  );

  const boxPrice = Math.max(0, Number(input.boxPrice) || 0);
  const box = money(boxPrice * quantity);
  const product = money(input.clientPrice * quantity);
  const shippingBase = money(cell.price);
  // Handling (picking + packing) is charged per order and grows with the parcel size.
  const handling = handlingForQuantity(
    input.handlingFee ?? 0,
    quantity,
    input.handlingGrows === false ? FLAT_HANDLING : input.handlingLadder,
  );
  const commissionRate = Math.max(0, input.commissionPct ?? 0) / 100;
  const discountRate = Math.min(100, Math.max(0, input.logisticsDiscountPct ?? 0)) / 100;
  const commission = money(product * commissionRate);
  const shipping = discountedShipping(shippingBase, discountRate, cell.carrierCostRmb, input.fxRmbPerEur);
  const discount = money(shippingBase - shipping);
  const cogs = money(product + commission + shipping + handling + box);

  return {
    gridVersion: cell.gridVersion,
    carrier: cell.carrier,
    destination: cell.destination.toUpperCase(),
    channel: cell.channel,
    quantity,
    weightG: parcelWeight,
    billedWeightG: billed,
    ...(manualG != null ? { billedWeightManual: true } : {}),
    volumetricWeightG: volumetric,
    iossRequired: cell.iossRequired === true,
    clientPrice: money(input.clientPrice),
    product,
    box,
    packagingWeightG,
    contentWeightG: parts.contentG,
    shippingBase,
    shipping,
    handling,
    commission,
    discount,
    cogs,
    cogsPerUnit: money(cogs / quantity),
    deliveryRange: cell.deliveryRange ?? null,
    lineName: cell.lineName ?? null,
    weightMinG: cell.weightMinG,
    weightMaxG: cell.weightMaxG,
    selectionReason: selected.reason,
  };
}

/**
 * Client transport after the palier discount, never below the carrier cost (when the
 * internal cost of the cell is known): the discount only eats into Voltship's markup.
 */
export function discountedShipping(
  price: number,
  discountRate: number,
  carrierCostRmb?: number | null,
  fxRmbPerEur?: number | null,
) {
  const discounted = money(price - price * Math.min(1, Math.max(0, discountRate)));
  const fx = Number(fxRmbPerEur);
  const cost = Number(carrierCostRmb);
  if (carrierCostRmb == null || !Number.isFinite(cost) || cost <= 0 || !Number.isFinite(fx) || fx <= 0) {
    return discounted;
  }
  const floor = Math.ceil((cost / fx) * 100 - 1e-9) / 100;
  return money(Math.min(price, Math.max(discounted, floor)));
}

/** "251–300 g" label for a rate bracket. */
export function formatWeightTier(weightMinG: number, weightMaxG: number) {
  return `${weightMinG}–${weightMaxG} g`;
}

/** Quantities shown in the COGS 1–5 matrix. */
export const COGS_MATRIX_QUANTITIES = [1, 2, 3, 4, 5] as const;

/**
 * Markets a product is sold on, from its brief (`destination_markets`, e.g. "FR, DE").
 * Falls back to FR. The first market is the primary one.
 */
export function parseDestinationMarkets(raw: string | null | undefined, fallback = "FR") {
  const markets: string[] = [];
  for (const part of (raw ?? "").split(/[,;/|]/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const code = normalizeDestination(trimmed, "");
    if (code && !markets.includes(code)) markets.push(code);
  }
  return markets.length > 0 ? markets : [fallback];
}

/**
 * True when the live grid no longer matches the frozen accepted quote: either the
 * active grid version moved on, or the single-unit live shipping price differs from
 * the frozen one. The accepted snapshot stays the contractual figure for quantity 1.
 */
export function ratesChangedSinceQuote(
  snapshot: Pick<AcceptedQuoteSnapshot, "gridVersion" | "shipping" | "cogs"> | null,
  live: Pick<CogsBreakdown, "shipping" | "cogs"> | null,
  activeGridVersion: string | null,
) {
  if (!snapshot) return false;
  if (activeGridVersion && activeGridVersion !== snapshot.gridVersion) return true;
  if (!live) return false;
  return money(live.shipping) !== money(snapshot.shipping) || money(live.cogs) !== money(snapshot.cogs);
}

/** "2026-09-21.1" → "2026-09-21"; null when the version does not start with a date. */
export function gridVersionDate(version: string | null | undefined) {
  const match = (version ?? "").match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

export function freezeQuote(
  breakdown: CogsBreakdown,
  acceptedAt = new Date().toISOString(),
): AcceptedQuoteSnapshot {
  return { ...breakdown, acceptedAt };
}

export function parseAcceptedQuoteSnapshot(raw: unknown): AcceptedQuoteSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const channel = row.channel ?? row.shipping_channel;
  const acceptedAt = row.acceptedAt ?? row.accepted_at;
  const gridVersion = row.gridVersion ?? row.grid_version;
  if (
    typeof gridVersion !== "string" ||
    typeof row.carrier !== "string" ||
    typeof row.destination !== "string" ||
    typeof channel !== "string" ||
    typeof acceptedAt !== "string"
  ) {
    return null;
  }

  const number = (camel: string, snake = camel) => {
    const value = Number(row[camel] ?? row[snake]);
    return Number.isFinite(value) ? value : null;
  };
  const weightG = number("weightG", "weight_g");
  const clientPrice = number("clientPrice", "client_price");
  const shippingBase = number("shippingBase", "shipping_base");
  const shipping = number("shipping");
  const handling = number("handling");
  const commission = number("commission");
  const discount = number("discount");
  const cogs = number("cogs");
  const quantityRaw = number("quantity");
  const quantity = quantityRaw != null && quantityRaw >= 1 ? Math.round(quantityRaw) : 1;
  if (
    weightG == null ||
    clientPrice == null ||
    shipping == null ||
    handling == null ||
    cogs == null
  ) {
    return null;
  }

  return {
    gridVersion,
    carrier: row.carrier,
    destination: row.destination,
    channel: channel as ShippingChannel,
    quantity,
    weightG,
    billedWeightG: number("billedWeightG", "billed_weight_g") ?? weightG,
    volumetricWeightG: number("volumetricWeightG", "volumetric_weight_g"),
    iossRequired: (row.iossRequired ?? row.ioss_required) === true,
    clientPrice,
    product: number("product") ?? clientPrice * quantity,
    shippingBase: shippingBase ?? shipping,
    shipping,
    handling,
    commission: commission ?? 0,
    discount: discount ?? 0,
    cogs,
    cogsPerUnit: number("cogsPerUnit", "cogs_per_unit") ?? cogs / quantity,
    deliveryRange:
      typeof (row.deliveryRange ?? row.delivery_range) === "string"
        ? String(row.deliveryRange ?? row.delivery_range)
        : null,
    lineName:
      typeof (row.lineName ?? row.line_name) === "string"
        ? String(row.lineName ?? row.line_name)
        : null,
    weightMinG: number("weightMinG", "weight_min_g") ?? weightG,
    weightMaxG: number("weightMaxG", "weight_max_g") ?? weightG,
    selectionReason:
      row.selectionReason === "preferred" || row.selectionReason === "fallback_preferred_unavailable"
        ? row.selectionReason
        : "cheapest",
    acceptedAt,
  };
}

/**
 * Prices promised to a client for a product, by market then quantity: total parcel price
 * in EUR (product + transport + handling), e.g. { "IT": { "1": 9.75, "2": 14.5 } }.
 * Stored in products_cache.quote_json.announced_prices.
 */
export type AnnouncedPrices = Record<string, Record<string, number>>;

export function parseAnnouncedPrices(raw: unknown): AnnouncedPrices {
  const out: AnnouncedPrices = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [market, byQty] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Z]{2}$/.test(market) || !byQty || typeof byQty !== "object") continue;
    for (const [qty, value] of Object.entries(byQty as Record<string, unknown>)) {
      const price = Number(value);
      if (!/^[1-9]$/.test(qty) || !Number.isFinite(price) || price <= 0) continue;
      (out[market] ??= {})[qty] = money(price);
    }
  }
  return out;
}

export function announcedPriceFor(prices: AnnouncedPrices, destination: string, quantity: number) {
  const value = prices[destination.toUpperCase()]?.[String(quantity)];
  return value != null && value > 0 ? value : null;
}

/** Last day (YYYY-MM-DD, inclusive) each market's announced prices are guaranteed. */
export type AnnouncedUntil = Record<string, string>;

export function parseAnnouncedUntil(raw: unknown): AnnouncedUntil {
  const out: AnnouncedUntil = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [market, value] of Object.entries(raw as Record<string, unknown>)) {
    if (/^[A-Z]{2}$/.test(market) && typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
      out[market] = value;
    }
  }
  return out;
}

export function todayIso(now: Date = new Date()) {
  return now.toISOString().slice(0, 10);
}

/** True once the guarantee date of the market is past (no date = guaranteed until removed). */
export function announcedExpired(until: AnnouncedUntil, market: string, today: string = todayIso()) {
  const last = until[market.toUpperCase()];
  return last != null && last < today;
}

/**
 * Announced prices still guaranteed today (quote_json.announced_prices minus the markets whose
 * `announced_until` date is past): an expired market falls back to the live palier rule.
 */
export function activeAnnouncedPrices(quoteJson: Record<string, unknown> | null | undefined, today: string = todayIso()) {
  const prices = parseAnnouncedPrices(quoteJson?.announced_prices);
  const until = parseAnnouncedUntil(quoteJson?.announced_until);
  for (const market of Object.keys(prices)) if (announcedExpired(until, market, today)) delete prices[market];
  return prices;
}

/**
 * Kit prices promised to a client: the main product ×1 + N units of ONE companion product
 * (e.g. a sprayer + 3 refills), by market, companion product id, then companion quantity:
 * { "IT": { "<refill id>": { "1": 10.48, "3": 11.92 } } }. Total parcel price in EUR
 * (products + transport + handling). Stored in the MAIN product's quote_json.announced_kits;
 * the guarantee date is the market's `announced_until`, shared with the single prices.
 */
export type AnnouncedKits = Record<string, Record<string, Record<string, number>>>;

/** Companion quantities offered in the kit form (×1 … ×6). */
export const KIT_QUANTITIES = [1, 2, 3, 4, 5, 6] as const;

export function parseAnnouncedKits(raw: unknown): AnnouncedKits {
  const out: AnnouncedKits = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [market, byCompanion] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Z]{2}$/.test(market) || !byCompanion || typeof byCompanion !== "object") continue;
    for (const [companionId, byQty] of Object.entries(byCompanion as Record<string, unknown>)) {
      if (!companionId || !byQty || typeof byQty !== "object") continue;
      for (const [qty, value] of Object.entries(byQty as Record<string, unknown>)) {
        const price = Number(value);
        if (!/^[1-9]$/.test(qty) || !Number.isFinite(price) || price <= 0) continue;
        ((out[market] ??= {})[companionId] ??= {})[qty] = money(price);
      }
    }
  }
  return out;
}

/** Kit prices still guaranteed today (markets whose `announced_until` is past are dropped). */
export function activeAnnouncedKits(quoteJson: Record<string, unknown> | null | undefined, today: string = todayIso()) {
  const kits = parseAnnouncedKits(quoteJson?.announced_kits);
  const until = parseAnnouncedUntil(quoteJson?.announced_until);
  for (const market of Object.keys(kits)) if (announcedExpired(until, market, today)) delete kits[market];
  return kits;
}

/**
 * Locked kit price of a parcel, or null: the parcel must hold exactly the main product ×1
 * and one other product (any quantity with a price) — nothing else.
 */
export function announcedKitPriceFor(
  kits: AnnouncedKits,
  destination: string,
  mainId: string,
  lines: Array<{ productId: string; quantity: number }>,
) {
  const byProduct = new Map<string, number>();
  for (const line of lines) {
    if (line.quantity > 0) byProduct.set(line.productId, (byProduct.get(line.productId) ?? 0) + line.quantity);
  }
  if (byProduct.size !== 2 || byProduct.get(mainId) !== 1) return null;
  const [companionId, quantity] = [...byProduct.entries()].find(([id]) => id !== mainId)!;
  const value = kits[destination.toUpperCase()]?.[companionId]?.[String(quantity)];
  return value != null && value > 0 ? value : null;
}

/**
 * The first locked kit price matching the parcel, trying each product of the parcel as the
 * kit's main product (the price lives on the main product's sheet).
 */
export function matchAnnouncedKit<P extends { id: string; quote_json?: Record<string, unknown> | null }>(
  lines: Array<{ product: P; quantity: number }>,
  destination: string,
  today: string = todayIso(),
) {
  const flat = lines.map((line) => ({ productId: line.product.id, quantity: line.quantity }));
  const seen = new Set<string>();
  for (const line of lines) {
    if (seen.has(line.product.id)) continue;
    seen.add(line.product.id);
    const price = announcedKitPriceFor(activeAnnouncedKits(line.product.quote_json, today), destination, line.product.id, flat);
    if (price != null) return price;
  }
  return null;
}

export type AnnouncedAlertStatus = "expired" | "loss" | "low_margin" | "expiring" | "no_data" | "ok";

/** Days before the guarantee date from which an announced price is flagged « expire bientôt ». */
export const ANNOUNCED_EXPIRY_WARNING_DAYS = 14;

/**
 * Health of one locked price: expired, selling at a loss, under the alert threshold, close
 * to its guarantee date, impossible to compute (product data / rate missing) or fine.
 */
export function classifyAnnouncedPrice(input: {
  until: string | null;
  today: string;
  margin: number | null;
  threshold: number;
}): AnnouncedAlertStatus {
  if (input.until && input.until < input.today) return "expired";
  if (input.margin == null) return "no_data";
  if (input.margin < 0) return "loss";
  if (input.margin < input.threshold) return "low_margin";
  if (input.until) {
    const days = (Date.parse(`${input.until}T00:00:00Z`) - Date.parse(`${input.today}T00:00:00Z`)) / 86_400_000;
    if (days <= ANNOUNCED_EXPIRY_WARNING_DAYS) return "expiring";
  }
  return "ok";
}

/**
 * The client pays exactly the announced total: product, commission and handling stay as
 * computed, the transport line absorbs the difference (it is what was negotiated).
 */
export function applyAnnouncedPrice(breakdown: CogsBreakdown, price: number): CogsBreakdown {
  const shipping = money(
    price - breakdown.product - breakdown.commission - breakdown.handling - (breakdown.box ?? 0),
  );
  return {
    ...breakdown,
    shipping,
    discount: money(breakdown.shippingBase - shipping),
    cogs: money(price),
    cogsPerUnit: money(price / breakdown.quantity),
    announced: true,
  };
}

/** Auto carriers of a market from the `auto_carriers` setting (null = no restriction). */
export function autoCarriersFor(map: Record<string, string[]> | null | undefined, destination: string) {
  const list = map?.[normalizeDestination(destination)];
  return list && list.length > 0 ? list : null;
}

/** True when the carrier is outside the market's automatic set (limited postcode coverage). */
export function isLimitedCoverageCarrier(carrier: string, autoCarriers: string[] | null | undefined) {
  if (!autoCarriers || autoCarriers.length === 0) return false;
  return !autoCarriers.some((name) => name.toLowerCase() === carrier.toLowerCase());
}

/**
 * Grid category used to price a product channel. The carrier grid has no "liquid" sheet:
 * liquids ship on the cosmetics / sensitive lines (Tongyou 特敏感, Huahan 特惠 PK0573,
 * YunExpress 化妆品), so `liquid_perfume` is priced as `cosmetics`.
 */
export function gridChannel<T extends string | null | undefined>(channel: T): T | "cosmetics" {
  return channel === "liquid_perfume" ? "cosmetics" : channel;
}

/**
 * Most constraining line first: a parcel ships on the channel of its most sensitive item.
 * Carrier answers (Oct. 2026 — Tongyou, YunExpress, Huahan, 4PX):
 * - a sensitive line (Tongyou 特敏感, Huahan PK0573) takes battery, magnetic, cosmetics,
 *   supplements and liquids together;
 * - a battery line takes battery + weak magnetic + standard, not (liquid) cosmetics;
 * - a cosmetics line takes cosmetics, and a kit battery device + cosmetic refill (decided by
 *   Voltship 23/10/2026: battery + oil = cosmetics; Tongyou TK特货 / YunExpress MUZXR take it);
 * - a standard line takes standard only.
 */
const PARCEL_CHANNEL_ORDER: ShippingChannel[] = ["sensitive_other", "electronics_battery", "cosmetics", "magnetic", "standard"];

/** True when cosmetics share the parcel with a battery or magnetic item (a kit). */
function isCosmeticsKit(present: Set<string | null | undefined>) {
  return present.has("cosmetics") && (present.has("electronics_battery") || present.has("magnetic"));
}

/**
 * Grid channel of a parcel holding several products. Sensitive > battery > cosmetics >
 * magnetic > standard, except that cosmetics mixed with a battery or magnetic item (a kit:
 * device + refill) ship on the cosmetics line.
 */
export function parcelChannel(channels: Array<ShippingChannel | string | null | undefined>): ShippingChannel | null {
  const present = new Set(channels.map((channel) => gridChannel(channel)).filter(Boolean));
  if (!present.has("sensitive_other") && isCosmeticsKit(present)) return "cosmetics";
  return PARCEL_CHANNEL_ORDER.find((channel) => present.has(channel)) ?? null;
}

/**
 * Product that leads a parcel holding several products: the one on the parcel's line
 * (see parcelChannel), except in a kit (battery + cosmetics → cosmetics line), where the
 * device leads: the item on the most constraining line of its own, whatever the order of the
 * lines. The whole parcel is priced on that line; the lead's market and carrier choice apply.
 * Products without a channel count as standard. Null when the list is empty.
 */
export function parcelLead<T extends { shipping_channel?: string | null }>(
  products: T[],
): { lead: T; channel: ShippingChannel } | null {
  if (products.length === 0) return null;
  const own = (product: T) => gridChannel(product.shipping_channel ?? "standard");
  const channel = parcelChannel(products.map((product) => product.shipping_channel ?? "standard")) ?? "standard";
  const rank = (product: T) => {
    const index = PARCEL_CHANNEL_ORDER.indexOf(own(product) as ShippingChannel);
    return index < 0 ? PARCEL_CHANNEL_ORDER.length : index;
  };
  const mostConstraining = () =>
    products.reduce((best, product) => (rank(product) < rank(best) ? product : best), products[0]);
  const kit = channel === "cosmetics" && isCosmeticsKit(new Set(products.map(own)));
  const lead = kit ? mostConstraining() : (products.find((product) => own(product) === channel) ?? mostConstraining());
  return { lead, channel };
}

/** One product line of a composed parcel (main product + its upsells). */
export type BundleItem = {
  productId: string;
  title: string;
  quantity: number;
  /** Client price per unit (€). */
  clientPrice: number;
  /** Product weight per unit (g), without packaging. */
  weightG: number;
  boxPrice?: number | null;
  boxWeightG?: number | null;
};

export type BundleBreakdown = {
  items: Array<BundleItem & { product: number }>;
  units: number;
  /** Products (+ boxes) and packaging; weightG = contentWeightG + packagingWeightG. */
  contentWeightG: number;
  packagingWeightG: number;
  weightG: number;
  billedWeightG: number;
  carrier: string;
  lineName: string | null;
  deliveryRange: string | null;
  selectionReason: SelectionReason;
  product: number;
  commission: number;
  box: number;
  shippingBase: number;
  shipping: number;
  handling: number;
  cogs: number;
  /** True when a locked kit price replaced the computed total (transport absorbs the gap). */
  announced?: boolean;
};

/** A locked kit price on a parcel: products, commission, boxes and handling stay, transport absorbs the difference. */
export function applyAnnouncedBundlePrice(breakdown: BundleBreakdown, price: number): BundleBreakdown {
  return {
    ...breakdown,
    shipping: money(price - breakdown.product - breakdown.commission - breakdown.box - breakdown.handling),
    cogs: money(price),
    announced: true,
  };
}

/**
 * COGS of ONE parcel holding several products (the main product and the upsells the client
 * picks): products + commission, one transport at the total weight (contents + packaging,
 * gram-exact), boxes at cost, handling once for all the units. Same rules as calculateCogs.
 */
export function calculateBundleCogs(
  input: Omit<PricingInput, "clientPrice" | "weightG" | "quantity" | "boxPrice" | "boxWeightG"> & {
    items: BundleItem[];
    /** Smallest packaging for the parcel (a product's own packaging) when no fixed weight is set. */
    packagingFloorG?: number | null;
  },
): BundleBreakdown | null {
  const items = input.items.filter(
    (item) => item.quantity > 0 && Number.isInteger(item.quantity) && validNumber(item.clientPrice) && item.weightG > 0,
  );
  if (items.length === 0) return null;
  const units = items.reduce((sum, item) => sum + item.quantity, 0);
  const contentWeightG = items.reduce(
    (sum, item) => sum + (item.weightG + Math.max(0, Number(item.boxWeightG) || 0)) * item.quantity,
    0,
  );
  const fixed = input.packagingWeightG;
  const packagingWeightG =
    fixed != null && Number.isFinite(Number(fixed))
      ? Math.max(0, Number(fixed))
      : Math.max(Math.max(0, Number(input.packagingFloorG) || 0), packagingWeightFor(contentWeightG, input.packagingLadder));
  const weightG = contentWeightG + packagingWeightG;
  // Volumetric weight needs every item's dimensions: the actual weight is used for a bundle.
  const selected = selectRateCell(input.cells, { ...input, weightG, quantity: 1, dimensionsCm: null });
  if (!selected) return null;
  const { cell } = selected;
  const billed = billedWeightG({ actualG: weightG, quantity: 1, carrier: cell.carrier, destination: cell.destination });
  const lines = items.map((item) => ({ ...item, product: money(item.clientPrice * item.quantity) }));
  const product = money(lines.reduce((sum, line) => sum + line.product, 0));
  const box = money(items.reduce((sum, item) => sum + Math.max(0, Number(item.boxPrice) || 0) * item.quantity, 0));
  const commission = money(product * (Math.max(0, input.commissionPct ?? 0) / 100));
  const discountRate = Math.min(100, Math.max(0, input.logisticsDiscountPct ?? 0)) / 100;
  const shippingBase = money(cell.price);
  const shipping = discountedShipping(shippingBase, discountRate, cell.carrierCostRmb, input.fxRmbPerEur);
  const handling = handlingForQuantity(
    input.handlingFee ?? 0,
    units,
    input.handlingGrows === false ? FLAT_HANDLING : input.handlingLadder,
  );
  return {
    items: lines,
    units,
    contentWeightG,
    packagingWeightG,
    weightG,
    billedWeightG: billed,
    carrier: cell.carrier,
    lineName: cell.lineName ?? null,
    deliveryRange: cell.deliveryRange ?? null,
    selectionReason: selected.reason,
    product,
    commission,
    box,
    shippingBase,
    shipping,
    handling,
    cogs: money(product + commission + shipping + handling + box),
  };
}
