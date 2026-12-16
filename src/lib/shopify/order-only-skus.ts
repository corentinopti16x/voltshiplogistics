import "server-only";
import { randomUUID } from "crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { parseShopMarkets } from "./shop-markets";
import { isServiceLine } from "./sku-fix-core";

/** Days of recent orders scanned for SKUs that have no Voltship product. */
const WINDOW_DAYS = 7;
/** Products created per run at most (all clients). */
const MAX_PER_RUN = 30;

type OrderLine = { sku?: unknown; title?: unknown; price?: unknown };

export type OrderOnlySku = {
  clientId: string;
  shopId: string;
  sku: string;
  title: string;
  orders: number;
  firstDate: string;
};

const norm = (sku: string) => sku.trim().toUpperCase();

/**
 * SKUs sold on recent Shopify orders that no Voltship product knows (not a product SKU,
 * not a mapped Shopify SKU). Typical case: an option or upsell added to the store that is
 * not in its product catalog (hidden product, upsell app line). Service lines are skipped.
 */
export function findOrderOnlySkus(
  orders: Array<{ client_id: string; shop_id: string | null; order_date: string; line_items_json: unknown }>,
  known: Map<string, Set<string>>,
): OrderOnlySku[] {
  const found = new Map<string, OrderOnlySku>();
  for (const order of orders) {
    if (!order.shop_id || !Array.isArray(order.line_items_json)) continue;
    const seen = new Set<string>();
    for (const line of order.line_items_json as OrderLine[]) {
      const sku = typeof line?.sku === "string" ? line.sku.trim() : "";
      const title = typeof line?.title === "string" ? line.title.trim() : "";
      if (!sku || isServiceLine(title)) continue;
      const key = `${order.client_id}|${norm(sku)}`;
      if (known.get(order.client_id)?.has(norm(sku)) || seen.has(key)) continue;
      seen.add(key);
      const current = found.get(key);
      if (current) {
        current.orders += 1;
        if (order.order_date < current.firstDate) current.firstDate = order.order_date;
      } else {
        found.set(key, {
          clientId: order.client_id,
          shopId: order.shop_id,
          sku,
          title: title || sku,
          orders: 1,
          firstDate: order.order_date,
        });
      }
    }
  }
  return [...found.values()].sort((a, b) => b.orders - a.orders);
}

async function knownSkus(admin: ReturnType<typeof createAdminClient>) {
  const known = new Map<string, Set<string>>();
  const add = (clientId: string, sku: unknown) => {
    if (typeof sku !== "string" || !sku.trim()) return;
    if (!known.has(clientId)) known.set(clientId, new Set());
    known.get(clientId)!.add(norm(sku));
  };
  for (let from = 0; from < 100000; from += 1000) {
    const { data, error } = await admin.from("products_cache").select("client_id, sku").range(from, from + 999);
    if (error) throw error;
    for (const row of data ?? []) add(row.client_id, row.sku);
    if (!data || data.length < 1000) break;
  }
  for (let from = 0; from < 100000; from += 1000) {
    const { data, error } = await admin
      .from("sku_maps")
      .select("client_id, shopify_sku, eccang_sku")
      .range(from, from + 999);
    if (error) throw error;
    for (const row of data ?? []) {
      add(row.client_id, row.shopify_sku);
      add(row.client_id, row.eccang_sku);
    }
    if (!data || data.length < 1000) break;
  }
  for (let from = 0; from < 200000; from += 1000) {
    const { data, error } = await admin
      .from("shopify_products_cache")
      .select("client_id, sku")
      .not("imported_product_id", "is", null)
      .range(from, from + 999);
    if (error) throw error;
    for (const row of data ?? []) add(row.client_id, row.sku);
    if (!data || data.length < 1000) break;
  }
  return known;
}

/**
 * Every product sync: a SKU sold on Shopify orders without a Voltship product gets one,
 * automatically ("à compléter", like an auto-imported product), with its SKU mapped, so
 * it shows up in the sourcing queue to be priced and is never shipped without a price.
 */
export async function importOrderOnlySkus() {
  const admin = createAdminClient();
  const since = new Date(Date.now() - WINDOW_DAYS * 86400000).toISOString().slice(0, 10);
  const orders: Array<{ client_id: string; shop_id: string | null; order_date: string; line_items_json: unknown }> = [];
  for (let from = 0; from < 100000; from += 1000) {
    const { data, error } = await admin
      .from("shopify_orders_cache")
      .select("client_id, shop_id, order_date, line_items_json")
      .gte("order_date", since)
      .not("cancelled", "is", true)
      .range(from, from + 999);
    if (error) throw error;
    orders.push(...((data ?? []) as typeof orders));
    if (!data || data.length < 1000) break;
  }
  const missing = findOrderOnlySkus(orders, await knownSkus(admin)).slice(0, MAX_PER_RUN);
  const created: Array<{ clientId: string; sku: string; orders: number }> = [];
  for (const item of missing) {
    const { data: shop } = await admin.from("shops").select("market").eq("id", item.shopId).maybeSingle();
    const markets = parseShopMarkets(typeof shop?.market === "string" ? shop.market : null);
    const id = randomUUID();
    const { error } = await admin.from("products_cache").insert({
      id,
      client_id: item.clientId,
      airtable_record_id: `pending:${id}`,
      sku: item.sku,
      title: item.title,
      created_date: new Date().toISOString().slice(0, 10),
      lifecycle_status: "testing",
      sourcing_status: "validated",
      // Not "imported_auto": the catalog reconcile archives auto products no Shopify listing
      // points to, and these have no listing (that is the whole point).
      migration_state: "imported_pending",
      quote_json: {
        _request: {
          description: `Vendu sur ${item.orders} commande(s) Shopify depuis le ${item.firstDate} sans fiche produit (option ou upsell hors catalogue).`,
          destination_markets: markets.length > 0 ? markets.join(",") : "FR",
          notes: "Créée automatiquement depuis les commandes : prix d'achat et poids à compléter.",
        },
        _order_only: { first_order_date: item.firstDate, orders: item.orders },
        _sync: { status: "pending" },
      },
    });
    if (error) {
      console.error(`[order-only-sku] ${item.sku}: ${error.message}`);
      continue;
    }
    await admin
      .from("sku_maps")
      .upsert(
        { client_id: item.clientId, shop_id: item.shopId, shopify_sku: item.sku, airtable_record_id: `pending:${id}` },
        { onConflict: "client_id,shop_id,shopify_sku" },
      );
    created.push({ clientId: item.clientId, sku: item.sku, orders: item.orders });
    console.info(`[order-only-sku] fiche créée ${item.sku} (${item.orders} commandes)`);
  }
  return { scannedOrders: orders.length, created };
}
