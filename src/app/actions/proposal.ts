"use server";

import { getAuthContext } from "@/lib/auth/context";
import { EMPTY_CARRIER_RULES } from "@/lib/domain/carrier-rules";
import { indexLineSettings, lineSettingKey } from "@/lib/domain/line-settings";
import { PRICING_TIER_PRESETS, parsePricingTier } from "@/lib/domain/pricing-tiers";
import { loadLineSettings } from "@/lib/pricing/line-settings-server";
import { calculateProductCogsMatrix } from "@/lib/pricing/server";
import { readPricingSettings } from "@/lib/pricing/settings";
import { loadTransportOverview } from "@/lib/pricing/transport-server";
import type { ProductRow } from "@/lib/products/types";
import {
  PROPOSAL_MAX_ITEMS,
  PROPOSAL_QUANTITIES,
  cleanProposalItem,
  cleanProposalMarkets,
  type ProposalItemInput,
} from "@/lib/proposal/core";
import { createAdminClient } from "@/lib/supabase/admin";

export type ProposalCell = { quantity: number; total: number; perUnit: number };

export type ProposalMarket = {
  destination: string;
  /** Carrier line used for 1 unit (« YunExpress THPHR-CHC »). */
  line: string | null;
  /** Delivery time of that line (« 10-14 »): the team's setting first, else the grid's value. */
  delivery: string | null;
  /**
   * Split of the 1-unit price, same lines as the client's product page: the product (with the
   * palier's sourcing fee), the shipping and the handling.
   */
  unit: { product: number; shipping: number; handling: number } | null;
  /** One entry per parcel size, null when no line carries that weight. */
  cells: (ProposalCell | null)[];
  /** Other carrier lines for the same market (cheapest first), each with its own prices. */
  alternatives: ProposalAlternative[];
};

export type ProposalAlternative = {
  line: string;
  delivery: string | null;
  cells: (ProposalCell | null)[];
};

type PricedLine = ProposalAlternative & { unit: ProposalMarket["unit"] };

/** Other lines shown per market, besides the main (cheapest) one. */
const PROPOSAL_MAX_ALTERNATIVES = 3;

export type ProposalProduct = {
  name: string;
  weightG: number;
  channel: string;
  markets: ProposalMarket[];
};

export type ProposalResult =
  | { ok: true; products: ProposalProduct[] }
  | { ok: false; error: "forbidden" | "empty" | "markets" | "grid" | "failed" };

/**
 * Prices of a proposal for a prospect: the same engine as the product pages, run on values
 * typed by the team, with the palier's preset instead of a client. Nothing is saved.
 */
export async function buildProposalAction(input: {
  tier: string;
  markets: string[];
  items: ProposalItemInput[];
}): Promise<ProposalResult> {
  const ctx = await getAuthContext();
  if (!ctx || (ctx.role !== "sourcer" && ctx.role !== "voltship_admin")) {
    return { ok: false, error: "forbidden" };
  }
  try {
    const [settings, overview, lines] = await Promise.all([
      readPricingSettings(createAdminClient()),
      loadTransportOverview(null, null, { withClientPrices: false }),
      loadLineSettings().catch(() => ({ ready: false, settings: [] })),
    ]);
    const lineSettings = indexLineSettings(lines.settings);
    if (!overview.gridVersion) return { ok: false, error: "grid" };
    const markets = cleanProposalMarkets(
      input.markets ?? [],
      overview.destinations.map((item) => item.code),
    );
    if (markets.length === 0) return { ok: false, error: "markets" };
    const items = (input.items ?? [])
      .slice(0, PROPOSAL_MAX_ITEMS)
      .map((item) => cleanProposalItem(item, settings.fx_rmb_per_eur))
      .filter((item) => item != null);
    if (items.length === 0) return { ok: false, error: "empty" };
    const pricingProfile = PRICING_TIER_PRESETS[parsePricingTier(input.tier) ?? "gold"];

    const products: ProposalProduct[] = [];
    for (const item of items) {
      const draft = {
        id: "proposal",
        client_id: "",
        title: item.name,
        client_price: item.priceEur,
        weight_g: item.weightG,
        shipping_channel: item.channel,
        quote_json: {},
      } as unknown as ProductRow;
      const matrix = await calculateProductCogsMatrix(draft, {
        markets,
        quantities: PROPOSAL_QUANTITIES,
        carrierPreferences: {},
        carrierRules: EMPTY_CARRIER_RULES,
        pricingProfile,
      });
      if (matrix.missingReason === "grid") return { ok: false, error: "grid" };
      const toCells = (cells: (typeof matrix.markets)[number]["cells"]) =>
        cells.map((cell) =>
          cell.breakdown
            ? { quantity: cell.quantity, total: cell.breakdown.cogs, perUnit: cell.breakdown.cogsPerUnit }
            : null,
        );
      // Every other line able to ship the parcel, priced with the same engine (line forced).
      const alternativesByMarket = new Map<string, PricedLine[]>();
      const unitOf = (b: NonNullable<(typeof matrix.markets)[number]["cells"][number]["breakdown"]>) => ({
        product: Math.round((b.product + (b.box ?? 0) + b.commission) * 100) / 100,
        shipping: b.shipping,
        handling: b.handling,
      });
      // Lines still « pending » on the Transport page are offered too (to open if the prospect picks one).
      const pendingMatrix = await calculateProductCogsMatrix(draft, {
        markets,
        quantities: [1],
        carrierPreferences: {},
        carrierRules: EMPTY_CARRIER_RULES,
        pricingProfile,
        includePendingLines: true,
      });
      for (const market of matrix.markets) {
        const one = market.cells.find((cell) => cell.quantity === 1)?.breakdown ?? null;
        const seen = new Set([one ? `${one.carrier}|${one.lineName ?? ""}` : ""]);
        const alternatives: PricedLine[] = [];
        for (const option of pendingMatrix.markets.find((m) => m.destination === market.destination)?.options ?? []) {
          if (alternatives.length > PROPOSAL_MAX_ALTERNATIVES) break;
          const key = `${option.carrier}|${option.lineName ?? ""}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const forced = await calculateProductCogsMatrix(draft, {
            markets: [market.destination],
            quantities: PROPOSAL_QUANTITIES,
            carrierPreferences: { [market.destination]: { carrier: option.carrier, lineName: option.lineName } },
            carrierRules: EMPTY_CARRIER_RULES,
            pricingProfile,
            includePendingLines: true,
          });
          const forcedMarket = forced.markets[0];
          const first = forcedMarket?.cells.find((cell) => cell.quantity === 1)?.breakdown ?? null;
          // The engine falls back to another line when the forced one has no bracket: skip it.
          if (!forcedMarket || !first || `${first.carrier}|${first.lineName ?? ""}` !== key) continue;
          alternatives.push({
            line: option.lineName ?? option.carrier,
            delivery:
              lineSettings.get(lineSettingKey(market.destination, option.carrier, option.lineName))?.deliveryDays ??
              option.deliveryRange,
            cells: toCells(forcedMarket.cells),
            unit: unitOf(first),
          });
        }
        alternativesByMarket.set(market.destination, alternatives);
      }
      products.push({
        name: item.name,
        weightG: item.weightG,
        channel: item.channel,
        markets: matrix.markets.map((market) => {
          const one = market.cells.find((cell) => cell.quantity === 1)?.breakdown ?? null;
          const setting = one
            ? lineSettings.get(lineSettingKey(market.destination, one.carrier, one.lineName))
            : null;
          const open: PricedLine | null = one
            ? {
                line: one.lineName ?? one.carrier,
                delivery: setting?.deliveryDays ?? one.deliveryRange ?? null,
                unit: unitOf(one),
                cells: toCells(market.cells),
              }
            : null;
          // The cheapest line (open or pending) is the one shown first; the others below it.
          const pool = [...(open ? [open] : []), ...(alternativesByMarket.get(market.destination) ?? [])].sort(
            (a, b) => (a.cells[0]?.total ?? Infinity) - (b.cells[0]?.total ?? Infinity),
          );
          const best = pool[0] ?? null;
          return {
            destination: market.destination,
            line: best?.line ?? null,
            delivery: best?.delivery ?? null,
            unit: best?.unit ?? null,
            cells: best?.cells ?? toCells(market.cells),
            alternatives: pool
              .slice(1, 1 + PROPOSAL_MAX_ALTERNATIVES)
              .map(({ line, delivery, cells }) => ({ line, delivery, cells })),
          };
        }),
      });
    }
    return { ok: true, products };
  } catch {
    return { ok: false, error: "failed" };
  }
}
