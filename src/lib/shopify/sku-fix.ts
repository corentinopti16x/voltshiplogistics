import "server-only";

import { createAdminClient } from "@/lib/supabase/admin";
import { fetchVariantDetails, updateVariantSkus } from "./admin-api";
import { isFallbackSku } from "./sku";
import { isServiceLine, itemTitleKey, proposeSkus, skuError, type SkuFixKind, type TakenSku } from "./sku-fix-core";
import { parseShopMarkets } from "./shop-markets";
import { refreshClientEffectiveSkus } from "./sku-resolve";
import { accessTokenForConnectedShop } from "./sync";
import { pushProductIfEnabled } from "@/lib/eccang/sync";
import type { ProductRow } from "@/lib/products/types";

type ShopRow = {
  id: string;
  client_id: string;
  shopify_domain: string;
  access_token_encrypted: string | null;
  market: string | null;
  clients: { name: string; code: string | null } | Array<{ name: string; code: string | null }>;
};

type VariantRow = {
  id: string;
  client_id: string;
  shop_id: string;
  shopify_product_id: string;
  shopify_variant_id: string;
  title: string;
  sku: string | null;
  shopify_sku: string | null;
  sku_split: boolean | null;
  units_90d: number | null;
  imported_product_id: string | null;
  photo_url: string | null;
  status: string | null;
};

export type SkuFixItem = {
  key: string;
  clientId: string;
  clientName: string;
  shopId: string;
  shopDomain: string;
  shopifyProductId: string;
  variantId: string;
  productTitle: string;
  variantTitle: string | null;
  photoUrl: string | null;
  units90d: number;
  kind: SkuFixKind;
  /** SKU written on Shopify today (null: none). */
  currentSku: string | null;
  /** Other items of the client that carry the same Shopify SKU. */
  sharedWith: string[];
  proposal: string;
  /** Fixed on Shopify since the last sync: nothing to do. */
  alreadyFixed: boolean;
  /** Shipping insurance, free shipping…: not goods, not ticked by default. */
  service: boolean;
  /** Shopify product the variant belongs to TODAY (live read), null when Shopify no longer has it. */
  liveProductId: string | null;
};

export type SkuFixList = {
  items: SkuFixItem[];
  clients: Array<{ id: string; name: string }>;
  total: number;
  sold: number;
  liveErrors: string[];
};

async function pageAll<T>(fetchPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error?: unknown }>) {
  const rows: T[] = [];
  for (let from = 0; from < 100000; from += 1000) {
    const { data, error } = await fetchPage(from, from + 999);
    if (error) throw error;
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

function clientOf(shop: ShopRow) {
  return Array.isArray(shop.clients) ? shop.clients[0] : shop.clients;
}

async function loadShops() {
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("shops")
    .select("id, client_id, shopify_domain, access_token_encrypted, market, clients!inner(name, code)")
    .eq("status", "active");
  if (error) throw error;
  return (data ?? []) as ShopRow[];
}

/** Every SKU in use (all clients, all stores, Voltship products), with the item that owns it. */
async function loadAllSkus(): Promise<TakenSku[]> {
  const admin = createAdminClient();
  const variants = await pageAll<{ shopify_sku: string | null; imported_product_id: string | null; shop_id: string; shopify_product_id: string }>(
    (from, to) =>
      admin
        .from("shopify_products_cache")
        .select("shopify_sku, imported_product_id, shop_id, shopify_product_id")
        .not("shopify_sku", "is", null)
        .order("id")
        .range(from, to),
  );
  const products = await pageAll<{ id: string; sku: string | null }>((from, to) =>
    admin.from("products_cache").select("id, sku").not("sku", "is", null).order("id").range(from, to),
  );
  const out: TakenSku[] = [];
  for (const row of variants) {
    const sku = row.shopify_sku?.trim();
    if (sku && !isFallbackSku(sku)) out.push({ sku, owner: row.imported_product_id ?? `p:${row.shop_id}:${row.shopify_product_id}` });
  }
  for (const row of products) {
    const sku = row.sku?.trim();
    if (sku && !isFallbackSku(sku)) out.push({ sku, owner: row.id });
  }
  return out;
}

/** Variants that still sold in the last 90 days and need a SKU fix (badge count). */
export async function countSkuFixes() {
  const admin = createAdminClient();
  const { count } = await admin
    .from("shopify_products_cache")
    .select("id", { count: "exact", head: true })
    .like("sku", "SHOPIFY-%")
    .eq("status", "active")
    .gt("units_90d", 0);
  return count ?? 0;
}

/**
 * Every active Shopify variant without a usable SKU: none at all, or the SKU of another item
 * (the app then shows a `SHOPIFY-…` code). Sold ones first. Variant titles and current SKUs
 * are read live from Shopify for the listed variants (at most `limit`).
 */
export async function loadSkuFixList(options: { clientId?: string | null; all?: boolean; limit?: number } = {}): Promise<SkuFixList> {
  const admin = createAdminClient();
  const shops = (await loadShops()).filter((shop) => !options.clientId || shop.client_id === options.clientId);
  const allShops = await loadShops();
  const clients = [...new Map(allShops.map((shop) => [shop.client_id, clientOf(shop)?.name ?? "?"])).entries()]
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (shops.length === 0) return { items: [], clients, total: 0, sold: 0, liveErrors: [] };
  const shopById = new Map(shops.map((shop) => [shop.id, shop]));
  const clientIds = [...new Set(shops.map((shop) => shop.client_id))];

  const catalogue = await pageAll<VariantRow>((from, to) =>
    admin
      .from("shopify_products_cache")
      .select(
        "id, client_id, shop_id, shopify_product_id, shopify_variant_id, title, sku, shopify_sku, sku_split, units_90d, imported_product_id, photo_url, status",
      )
      .in("client_id", clientIds)
      .order("id")
      .range(from, to),
  );
  const active = catalogue.filter((row) => row.status === "active" && shopById.has(row.shop_id));
  const broken = active
    .filter((row) => isFallbackSku(row.sku))
    .sort((a, b) => Number(b.units_90d ?? 0) - Number(a.units_90d ?? 0));
  const sold = broken.filter((row) => Number(row.units_90d ?? 0) > 0).length;
  const listed = (options.all ? broken : broken.filter((row) => Number(row.units_90d ?? 0) > 0)).slice(
    0,
    options.limit ?? 300,
  );

  // Live Shopify read (titles of options, current SKU), one batch per shop.
  const liveErrors: string[] = [];
  const live = new Map<string, { productId: string; productTitle: string; vendor: string; variantTitle: string; sku: string | null }>();
  for (const shop of shops) {
    const ids = listed.filter((row) => row.shop_id === shop.id).map((row) => row.shopify_variant_id);
    if (ids.length === 0) continue;
    try {
      const token = await accessTokenForConnectedShop(shop);
      const details = await fetchVariantDetails(shop.shopify_domain, token, ids);
      for (const [variantId, detail] of details) live.set(`${shop.id}:${variantId}`, detail);
    } catch (error) {
      liveErrors.push(`${shop.shopify_domain}: ${error instanceof Error ? error.message : "lecture impossible"}`);
    }
  }

  // Who uses each real SKU of the client (to show the clash).
  const usersOfSku = new Map<string, Set<string>>();
  for (const row of catalogue) {
    const raw = row.shopify_sku?.trim();
    if (!raw) continue;
    const key = `${row.client_id}|${raw.toUpperCase()}`;
    const users = usersOfSku.get(key) ?? new Set<string>();
    users.add(row.title);
    usersOfSku.set(key, users);
  }

  // Same item = same Voltship product, or same product title in the same store (duplicated
  // pages): one SKU per item and option.
  const parent = new Map<string, string>();
  const find = (key: string): string => {
    let root = key;
    while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)!;
    return root;
  };
  const rawKey = (row: VariantRow) => row.imported_product_id ?? `p:${row.shop_id}:${row.shopify_product_id}`;
  const firstOfTitle = new Map<string, string>();
  for (const row of listed) {
    const key = rawKey(row);
    if (!parent.has(key)) parent.set(key, key);
    const title = live.get(`${row.shop_id}:${row.shopify_variant_id}`)?.productTitle ?? row.title;
    const titleKey = `${row.shop_id}|${itemTitleKey(title)}`;
    const first = firstOfTitle.get(titleKey);
    if (!first) firstOfTitle.set(titleKey, key);
    else if (find(first) !== find(key)) parent.set(find(key), find(first));
  }

  // Readable proposals (country + product + option number), never a SKU used by another item.
  const taken = (await loadAllSkus()).map((entry) => ({
    ...entry,
    owner: entry.owner && parent.has(entry.owner) ? find(entry.owner) : entry.owner,
  }));
  const inputs = listed.map((row) => {
    const shop = shopById.get(row.shop_id)!;
    const detail = live.get(`${row.shop_id}:${row.shopify_variant_id}`);
    return {
      key: row.id,
      country: parseShopMarkets(shop.market)[0] ?? "",
      groupKey: find(rawKey(row)),
      productTitle: detail?.productTitle ?? row.title,
      brands: [detail?.vendor, clientOf(shop)?.name, clientOf(shop)?.code],
      variantTitle: detail?.variantTitle ?? null,
    };
  });
  const proposals = proposeSkus(inputs, taken);

  const items: SkuFixItem[] = listed.map((row) => {
    const shop = shopById.get(row.shop_id)!;
    const detail = live.get(`${row.shop_id}:${row.shopify_variant_id}`);
    const currentSku = detail ? detail.sku : row.shopify_sku?.trim() || null;
    const kind: SkuFixKind = currentSku ? "shared" : "missing";
    const sharedWith = currentSku
      ? [...(usersOfSku.get(`${row.client_id}|${currentSku.toUpperCase()}`) ?? [])].filter((title) => title !== row.title)
      : [];
    return {
      key: row.id,
      clientId: row.client_id,
      clientName: clientOf(shop)?.name ?? "?",
      shopId: row.shop_id,
      shopDomain: shop.shopify_domain,
      shopifyProductId: row.shopify_product_id,
      variantId: row.shopify_variant_id,
      productTitle: detail?.productTitle ?? row.title,
      variantTitle: detail && !/^default title$/i.test(detail.variantTitle) ? detail.variantTitle : null,
      photoUrl: row.photo_url,
      units90d: Number(row.units_90d ?? 0),
      kind,
      currentSku,
      sharedWith,
      proposal: proposals.get(row.id) ?? "",
      // The SKU was changed on Shopify by someone else and no longer clashes: next sync fixes it.
      alreadyFixed: Boolean(detail && currentSku && currentSku !== (row.shopify_sku?.trim() || null) && sharedWith.length === 0),
      service: isServiceLine(detail?.productTitle ?? row.title),
      liveProductId: detail?.productId ?? null,
    };
  });
  return { items, clients, total: broken.length, sold, liveErrors };
}

export type SkuFixResult = { written: number; failed: Array<{ title: string; error: string }> };

/**
 * Writes the chosen SKUs into Shopify, then updates the app: cached Shopify SKU, SKU map of the
 * Voltship product (the old code is kept so past sales stay attached), product SKU when it was
 * the old `SHOPIFY-…` code, and the client's effective SKUs.
 */
export async function applySkuFixes(
  picks: Array<{ key: string; sku: string; productId?: string | null }>,
  options: { pushToEccang?: boolean } = {},
): Promise<SkuFixResult> {
  const admin = createAdminClient();
  const result: SkuFixResult = { written: 0, failed: [] };
  const wanted = new Map(picks.map((pick) => [pick.key, pick.sku.trim()]));
  // Product the variant belongs to on Shopify today (a re-created product changes it).
  const productOf = new Map(picks.filter((pick) => pick.productId).map((pick) => [pick.key, String(pick.productId)]));
  if (wanted.size === 0) return result;
  const rows: VariantRow[] = [];
  const keys = [...wanted.keys()];
  for (let i = 0; i < keys.length; i += 200) {
    const { data, error } = await admin
      .from("shopify_products_cache")
      .select(
        "id, client_id, shop_id, shopify_product_id, shopify_variant_id, title, sku, shopify_sku, sku_split, units_90d, imported_product_id, photo_url, status",
      )
      .in("id", keys.slice(i, i + 200));
    if (error) throw error;
    rows.push(...((data ?? []) as VariantRow[]));
  }

  const valid: VariantRow[] = [];
  for (const row of rows) {
    const error = skuError(wanted.get(row.id) ?? "");
    if (error) result.failed.push({ title: row.title, error: `SKU invalide (${error})` });
    else valid.push(row);
  }

  // The admin may give one SKU to several pages of a client (same item); a SKU used by ANOTHER
  // client is refused.
  const clientsOfSku = new Map<string, Set<string>>();
  for (const row of valid) {
    const key = wanted.get(row.id)!.toUpperCase();
    clientsOfSku.set(key, (clientsOfSku.get(key) ?? new Set<string>()).add(row.client_id));
  }
  const existing = await pageAll<{ shopify_sku: string | null; client_id: string }>((from, to) =>
    admin
      .from("shopify_products_cache")
      .select("shopify_sku, client_id")
      .not("shopify_sku", "is", null)
      .order("id")
      .range(from, to),
  );
  for (const row of existing) {
    const set = clientsOfSku.get((row.shopify_sku ?? "").trim().toUpperCase());
    if (set) set.add(row.client_id);
  }
  const accepted = valid.filter((row) => {
    const clash = (clientsOfSku.get(wanted.get(row.id)!.toUpperCase())?.size ?? 0) > 1;
    if (clash) result.failed.push({ title: row.title, error: `SKU « ${wanted.get(row.id)} » déjà utilisé chez un autre client` });
    return !clash;
  });

  const shops = new Map((await loadShops()).map((shop) => [shop.id, shop]));
  const byProduct = new Map<string, VariantRow[]>();
  for (const row of accepted) {
    const key = `${row.shop_id}|${productOf.get(row.id) ?? row.shopify_product_id}`;
    byProduct.set(key, [...(byProduct.get(key) ?? []), row]);
  }
  const touchedClients = new Set<string>();
  const touchedProducts = new Map<string, string>();
  for (const [key, group] of byProduct) {
    const [shopId, productId] = key.split("|");
    const shop = shops.get(shopId);
    if (!shop) {
      for (const row of group) result.failed.push({ title: row.title, error: "Boutique déconnectée" });
      continue;
    }
    try {
      const token = await accessTokenForConnectedShop(shop);
      const saved = await updateVariantSkus(
        shop.shopify_domain,
        token,
        productId,
        group.map((row) => ({ variantId: row.shopify_variant_id, sku: wanted.get(row.id)! })),
      );
      for (const row of group) {
        const sku = saved.get(row.shopify_variant_id) || wanted.get(row.id)!;
        await admin.from("shopify_products_cache").update({ shopify_sku: sku, sku_split: false }).eq("id", row.id);
        if (row.imported_product_id) {
          const { data: product } = await admin
            .from("products_cache")
            .select("id, sku, airtable_record_id")
            .eq("id", row.imported_product_id)
            .maybeSingle();
          if (product?.airtable_record_id) {
            await admin.from("sku_maps").upsert(
              { client_id: row.client_id, shop_id: row.shop_id, shopify_sku: sku, airtable_record_id: product.airtable_record_id },
              { onConflict: "client_id,shop_id,shopify_sku" },
            );
          }
          if (product) touchedProducts.set(product.id, row.client_id);
          if (product && (!product.sku || product.sku === row.sku)) {
            await admin.from("products_cache").update({ sku }).eq("id", product.id);
          }
        }
        result.written += 1;
      }
      touchedClients.add(shop.client_id);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Écriture Shopify impossible";
      for (const row of group) result.failed.push({ title: row.title, error: message });
    }
  }
  for (const clientId of touchedClients) await refreshClientEffectiveSkus(clientId);
  // Same SKU in the warehouse: create / update the product in ECCANG (no-op when not connected).
  // Not for automatic SKUs: an empty ECCANG product turns « SKU non reconnu » into a misleading
  // « stock insuffisant » (decided 30/11/2026); the Data agent maps the SKU in ECCANG instead.
  if (options.pushToEccang === false) return result;
  for (const [productId, clientId] of touchedProducts) {
    const { data: product } = await admin.from("products_cache").select("*").eq("id", productId).maybeSingle();
    if (product) await pushProductIfEnabled(clientId, product as ProductRow);
  }
  return result;
}

export type AutoSkuResult = {
  clients: number;
  written: number;
  cleared: number;
  failed: Array<{ title: string; error: string }>;
  skippedClients: string[];
  errors: string[];
};

/** A SKU this module would have proposed for a service line (country prefix + service word + index). */
const AUTO_SERVICE_SKU = /^[A-Z]{2}-.*(VERSAND|SPEDIZIONE|SHIPPING|LIVRAISON|ASSURANCE|INSURANCE|GARANTIE|WARRANTY|PROTECTION|ENVIO|SEGURO)[A-Z0-9-]*-\d{2}$/;

/**
 * Service lines (shipping insurance, free shipping…) must keep an EMPTY SKU: ECCANG ignores
 * them, whereas any SKU it does not know blocks the whole order. Clears the SKUs this module
 * wrote on such lines before the service words were complete (Versandschutz, Spedizione…).
 */
async function clearAutoServiceSkus(clientId: string, shops: Map<string, ShopRow>) {
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("shopify_products_cache")
    .select("id, shop_id, shopify_product_id, shopify_variant_id, title, shopify_sku")
    .eq("client_id", clientId)
    .eq("status", "active")
    .not("shopify_sku", "is", null);
  if (error) throw error;
  let cleared = 0;
  for (const row of data ?? []) {
    const sku = (row.shopify_sku ?? "").trim();
    if (!sku || !isServiceLine(row.title) || !AUTO_SERVICE_SKU.test(sku)) continue;
    const shop = shops.get(row.shop_id);
    if (!shop) continue;
    const token = await accessTokenForConnectedShop(shop);
    await updateVariantSkus(shop.shopify_domain, token, row.shopify_product_id, [{ variantId: row.shopify_variant_id, sku: "" }]);
    await admin.from("shopify_products_cache").update({ shopify_sku: null }).eq("id", row.id);
    cleared += 1;
  }
  if (cleared) await refreshClientEffectiveSkus(clientId);
  return cleared;
}

/**
 * Automatic SKU on new products (decided by Corentin on 30/11/2026). ECCANG ignores an order
 * line without SKU without telling anyone (the order leaves incomplete), but blocks an order
 * whose SKU it does not know. So every active variant with NO SKU on Shopify gets one written
 * by the app: the same readable proposal as « Corriger les SKU ». The warehouse then blocks the
 * order until the Data agent links the product, instead of shipping it without the item.
 *
 * Only empty SKUs are written (a SKU shared with another item is left to the manual screen),
 * never on service lines (shipping insurance, free shipping…), and only for clients whose
 * `shopify_sku_autowrite` is on. Each client is handled on its own (one failure does not stop
 * the others), smallest backlog first, within a time budget so the cron never times out.
 */
export async function autoWriteMissingSkus(options: { limitPerClient?: number; budgetMs?: number } = {}): Promise<AutoSkuResult> {
  const started = Date.now();
  const budget = options.budgetMs ?? 200_000;
  const admin = createAdminClient();
  const result: AutoSkuResult = { clients: 0, written: 0, cleared: 0, failed: [], skippedClients: [], errors: [] };
  const { data: clients, error } = await admin.from("clients").select("id, name, shopify_sku_autowrite");
  if (error) throw error;
  const shops = await loadShops();
  const shopById = new Map(shops.map((shop) => [shop.id, shop]));
  const withShop = new Set(shops.map((shop) => shop.client_id));

  // Smallest backlog first: a big store (hundreds of variants) never starves the others.
  const { data: backlogRows } = await admin
    .from("shopify_products_cache")
    .select("client_id")
    .eq("status", "active")
    .like("sku", "SHOPIFY-%")
    .is("shopify_sku", null);
  const backlog = new Map<string, number>();
  for (const row of backlogRows ?? []) backlog.set(row.client_id, (backlog.get(row.client_id) ?? 0) + 1);

  const order = (clients ?? [])
    .filter((client) => withShop.has(client.id))
    .sort((a, b) => (backlog.get(a.id) ?? 0) - (backlog.get(b.id) ?? 0));
  for (const client of order) {
    if (!client.shopify_sku_autowrite) {
      result.skippedClients.push(client.name);
      continue;
    }
    if (Date.now() - started > budget) {
      result.errors.push(`${client.name}: reporté au prochain passage (temps écoulé)`);
      continue;
    }
    try {
      result.cleared += await clearAutoServiceSkus(client.id, shopById);
      if (!backlog.get(client.id)) continue;
      const list = await loadSkuFixList({ clientId: client.id, all: true, limit: options.limitPerClient ?? 60 });
      result.errors.push(...list.liveErrors.map((message) => `${client.name}: ${message}`));
      const picks = list.items
        // Only variants Shopify still has: one deleted variant in a product's batch made Shopify
        // refuse the whole product (LED Drawing Board, Wallcade… stayed without SKU).
        .filter((item) => item.kind === "missing" && !item.service && !item.alreadyFixed && item.proposal && item.liveProductId)
        .map((item) => ({ key: item.key, sku: item.proposal, productId: item.liveProductId }));
      if (picks.length === 0) continue;
      result.clients += 1;
      const done = await applySkuFixes(picks, { pushToEccang: false });
      result.written += done.written;
      result.failed.push(...done.failed.map((fail) => ({ ...fail, title: `${client.name} · ${fail.title}` })));
    } catch (failure) {
      result.errors.push(`${client.name}: ${failure instanceof Error ? failure.message : "échec"}`);
    }
  }
  console.log("[auto-sku]", JSON.stringify(result));
  return result;
}
