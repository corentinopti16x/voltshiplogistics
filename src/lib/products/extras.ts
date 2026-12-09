/**
 * Small product settings stored in `products_cache.quote_json` (no schema change):
 * - `pack_pieces`: pieces shipped per unit sold on Shopify (a "set de 2" = 2). Factory
 *   price, client price and weight are entered for the WHOLE set, so the COGS stays per
 *   Shopify unit; the warehouse (ECCANG) must pick `pack_pieces` pieces per unit sold.
 * - `client_note` / `client_note_at`: a note written by Voltship that the client sees on
 *   his product page (unlike `sourcing_work.internal_notes`, which stays internal).
 * - `box_price_rmb` / `box_weight_g`: a box bought for the product (not every product has
 *   one). Its price (converted at the pricing FX rate) is billed with the product, its
 *   weight added to each unit of the parcel.
 */

import type { PackagingStep } from "../domain/pricing";

export const PACK_PIECES_MAX = 50;
export const CLIENT_NOTE_MAX = 2000;

type QuoteJson = Record<string, unknown> | null | undefined;

/** Pieces per unit sold (1 = sold alone). Invalid / missing values fall back to 1. */
export function packPieces(quoteJson: QuoteJson): number {
  const raw = Number(quoteJson?.pack_pieces);
  if (!Number.isInteger(raw) || raw < 1) return 1;
  return Math.min(raw, PACK_PIECES_MAX);
}

/** Parses the form value: empty → 1, otherwise an integer between 1 and PACK_PIECES_MAX (null = invalid). */
export function parsePackPieces(raw: unknown): number | null {
  const text = String(raw ?? "").trim();
  if (!text) return 1;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1 || value > PACK_PIECES_MAX) return null;
  return value;
}

/** Warehouse pieces to pick for `units` sold (units × pieces per set). */
export function piecesToShip(units: number, quoteJson: QuoteJson) {
  return units * packPieces(quoteJson);
}

export type ClientNote = { text: string; at: string | null };

/** Note visible by the client, or null when there is none. */
export function clientNote(quoteJson: QuoteJson): ClientNote | null {
  const text = typeof quoteJson?.client_note === "string" ? quoteJson.client_note.trim() : "";
  if (!text) return null;
  const at = typeof quoteJson?.client_note_at === "string" ? quoteJson.client_note_at : null;
  return { text, at };
}

/** Normalised note from the form (trimmed, capped); empty → null. */
export function parseClientNote(raw: unknown): string | null {
  const text = String(raw ?? "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!text) return null;
  return text.slice(0, CLIENT_NOTE_MAX);
}

/**
 * quote_json keys written by the sourcing sheet. The note date only moves when the text
 * changes, so saving the sheet again does not make an old note look new.
 */
export function withSheetExtras(
  quoteJson: QuoteJson,
  input: {
    batteryInternal: boolean;
    packPieces: number;
    clientNote: string | null;
    /** Box bought for the product; undefined = leave the stored box untouched. */
    boxPriceRmb?: number | null;
    boxWeightG?: number | null;
    /** Packaging fixed for this product (g); null = automatic; undefined = untouched. */
    packagingWeightG?: number | null;
    /** Customs / warehouse data sent to ECCANG; undefined = untouched. */
    customs?: ProductCustoms;
  },
  now: Date = new Date(),
) {
  const base = { ...(quoteJson ?? {}) };
  const previous = clientNote(quoteJson);
  const noteChanged = (previous?.text ?? null) !== input.clientNote;
  return {
    quote: {
      ...base,
      battery_internal: input.batteryInternal,
      pack_pieces: input.packPieces,
      client_note: input.clientNote,
      client_note_at: input.clientNote ? (noteChanged ? now.toISOString() : previous?.at ?? now.toISOString()) : null,
      ...(input.boxPriceRmb !== undefined ? { box_price_rmb: input.boxPriceRmb } : {}),
      ...(input.boxWeightG !== undefined ? { box_weight_g: input.boxWeightG } : {}),
      ...(input.packagingWeightG !== undefined ? { packaging_weight_g: input.packagingWeightG } : {}),
      ...(input.customs
        ? {
            declared_name_zh: input.customs.declaredNameZh,
            declared_name_en: input.customs.declaredNameEn,
            hs_code: input.customs.hsCode,
            length_cm: input.customs.lengthCm,
            width_cm: input.customs.widthCm,
            height_cm: input.customs.heightCm,
          }
        : {}),
    } as Record<string, unknown>,
    /** True when a new or edited note must be announced to the client. */
    noteChanged: noteChanged && input.clientNote != null,
  };
}

export type ProductBox = { priceRmb: number; weightG: number };

function nonNegative(raw: unknown) {
  if (raw == null || raw === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** Box of the product, or null when it ships without a bought box. */
export function productBox(quoteJson: QuoteJson): ProductBox | null {
  const priceRmb = nonNegative(quoteJson?.box_price_rmb) ?? 0;
  const weightG = nonNegative(quoteJson?.box_weight_g) ?? 0;
  if (priceRmb <= 0 && weightG <= 0) return null;
  return { priceRmb, weightG };
}

/** Box price billed to the client per unit (€), at the pricing FX rate (RMB per €). */
export function boxPriceEur(box: ProductBox | null, fxRmbPerEur: number) {
  if (!box || box.priceRmb <= 0 || !(fxRmbPerEur > 0)) return 0;
  return Math.round((box.priceRmb / fxRmbPerEur) * 10_000) / 10_000;
}

/** Packaging fixed for this product (grams), or null = automatic (Tarification ladder). */
export function productPackagingG(quoteJson: QuoteJson): number | null {
  const raw = quoteJson?.packaging_weight_g;
  if (raw == null || raw === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** Pricing-engine inputs for the box + packaging of a product. */
export function parcelExtras(
  quoteJson: QuoteJson,
  settings: { fx_rmb_per_eur: number; packaging_ladder: PackagingStep[] },
) {
  const box = productBox(quoteJson);
  return {
    boxPrice: boxPriceEur(box, settings.fx_rmb_per_eur),
    boxWeightG: box?.weightG ?? 0,
    packagingWeightG: productPackagingG(quoteJson),
    packagingLadder: settings.packaging_ladder,
    billedWeightByQty: billedWeightOverrides(quoteJson),
  };
}

/** Max quantity a billed weight can be entered for (« colis au volume »). */
export const BILLED_WEIGHT_MAX_QTY = 50;
/** Rows of the « Poids facturé » form (filled + empty ones). */
export const BILLED_WEIGHT_FORM_ROWS = 8;
/** Max billed weight that can be entered (grams). */
export const BILLED_WEIGHT_MAX_G = 30_000;

/**
 * One billed weight entered by hand: the carrier bills a parcel of `quantity` units at
 * `weightG` (carton « au volume »), since `at` (YYYY-MM-DD), with an optional note.
 */
export type BilledWeightEntry = { quantity: number; weightG: number; at: string | null; note: string | null };

/**
 * quote_json.billed_weight_by_qty: { "<quantity>": { g, at, note } }, sorted by quantity.
 * Bad entries are skipped.
 */
export function billedWeightEntries(quoteJson: QuoteJson): BilledWeightEntry[] {
  const raw = quoteJson?.billed_weight_by_qty;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const entries: BilledWeightEntry[] = [];
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const quantity = Number(key);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > BILLED_WEIGHT_MAX_QTY) continue;
    const row = value && typeof value === "object" ? (value as Record<string, unknown>) : { g: value };
    const weightG = Number(row.g);
    if (!Number.isFinite(weightG) || weightG <= 0 || weightG > BILLED_WEIGHT_MAX_G) continue;
    entries.push({
      quantity,
      weightG: Math.round(weightG),
      at: typeof row.at === "string" && /^\d{4}-\d{2}-\d{2}/.test(row.at) ? row.at.slice(0, 10) : null,
      note: typeof row.note === "string" && row.note.trim() ? row.note.trim().slice(0, 200) : null,
    });
  }
  return entries.sort((a, b) => a.quantity - b.quantity);
}

/** Pricing-engine map quantity → billed grams, or null when none was entered. */
export function billedWeightOverrides(quoteJson: QuoteJson): Record<number, number> | null {
  const entries = billedWeightEntries(quoteJson);
  if (entries.length === 0) return null;
  return Object.fromEntries(entries.map((entry) => [entry.quantity, entry.weightG]));
}

/**
 * Form value in kg ("2,1" or "2.1") → grams; empty → null (remove); invalid → NaN.
 */
export function parseBilledWeightKg(raw: unknown): number | null {
  const text = String(raw ?? "").trim().replace(",", ".");
  if (!text) return null;
  const kg = Number(text);
  if (!Number.isFinite(kg) || kg <= 0) return Number.NaN;
  const grams = Math.round(kg * 1000);
  return grams > BILLED_WEIGHT_MAX_G ? Number.NaN : grams;
}

/**
 * New billed_weight_by_qty after an edit: entries whose weight did not change keep their
 * date; new or changed ones get `today`. Returns the map and the quantities that changed.
 */
export function mergeBilledWeights(
  previous: BilledWeightEntry[],
  next: Array<{ quantity: number; weightG: number; note: string | null }>,
  today: string,
) {
  const before = new Map(previous.map((entry) => [entry.quantity, entry]));
  const map: Record<string, { g: number; at: string; note?: string }> = {};
  const changed: number[] = [];
  for (const row of next) {
    const old = before.get(row.quantity);
    const same = old != null && old.weightG === row.weightG;
    if (!same) changed.push(row.quantity);
    map[String(row.quantity)] = {
      g: row.weightG,
      at: same && old?.at ? old.at : today,
      ...(row.note ? { note: row.note } : {}),
    };
  }
  for (const old of previous) {
    if (!next.some((row) => row.quantity === old.quantity)) changed.push(old.quantity);
  }
  return { map, changed: changed.sort((a, b) => a - b) };
}

/** Form values: empty → null (no box); otherwise a number ≥ 0 (NaN = invalid). */
export function parseBoxField(raw: unknown): number | null {
  const text = String(raw ?? "").trim().replace(",", ".");
  if (!text) return null;
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 ? value : Number.NaN;
}

/** Customs / warehouse data of a product (ECCANG product sheet and carrier declarations). */
export type ProductCustoms = {
  /** Chinese name: warehouse title in ECCANG and Chinese customs declaration. */
  declaredNameZh: string | null;
  /** English customs declaration name (max 50 characters in ECCANG). */
  declaredNameEn: string | null;
  hsCode: string | null;
  /** Packed unit dimensions (cm): ECCANG sheet + volumetric weight of the parcel. */
  lengthCm: number | null;
  widthCm: number | null;
  heightCm: number | null;
};

function customsText(raw: unknown, max: number) {
  if (typeof raw !== "string") return null;
  const value = raw.replace(/\s+/g, " ").trim();
  return value ? value.slice(0, max) : null;
}

function customsCm(raw: unknown) {
  if (raw == null || raw === "") return null;
  const value = Number(String(raw).replace(",", "."));
  return Number.isFinite(value) && value > 0 && value <= 300 ? Math.round(value * 10) / 10 : null;
}

export function productCustoms(quoteJson: QuoteJson): ProductCustoms {
  return {
    declaredNameZh: customsText(quoteJson?.declared_name_zh, 255),
    declaredNameEn: customsText(quoteJson?.declared_name_en, 50),
    hsCode: customsText(quoteJson?.hs_code, 32)?.replace(/[^0-9.]/g, "") || null,
    lengthCm: customsCm(quoteJson?.length_cm),
    widthCm: customsCm(quoteJson?.width_cm),
    heightCm: customsCm(quoteJson?.height_cm),
  };
}

/** Customs fields of the sourcing sheet form. */
export function parseCustomsForm(get: (key: string) => unknown): ProductCustoms {
  return productCustoms({
    declared_name_zh: get("declared_name_zh"),
    declared_name_en: get("declared_name_en"),
    hs_code: get("hs_code"),
    length_cm: get("length_cm"),
    width_cm: get("width_cm"),
    height_cm: get("height_cm"),
  });
}
