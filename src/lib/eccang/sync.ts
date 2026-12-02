import "server-only";

import { isServiceLine } from "@/lib/shopify/sku-fix-core";

import { createAdminClient } from "@/lib/supabase/admin";
import { loadVariantSkuResolver } from "@/lib/shopify/sku-resolve";
import {
  callEccang,
  EccangApiError,
  getCredentialsForClient,
  isEccangConfigured,
  requireEccangClient,
  type ClientEccangConfig,
  type EccangCredentials,
} from "@/lib/eccang/client";
import {
  asnReferenceNo,
  isProductExistsError,
  isVoltshipOrderReference,
  mapAsnToInbound,
  mapExternalOrderToRow,
  mapInventoryToStock,
  mapOrderStatusToRow,
  mapProductToEccang,
  mapShopifyOrderToEccang,
  orderLinesForEccang,
  toWarehouseItems,
  orderLinesWithoutSku,
  orderNumberOf,
  orderReferenceNo,
  parseShippingMethodMap,
  resolveShippingMethod,
  responseCode,
  type EccangAsnRecord,
  type EccangInventoryRow,
  type EccangOrderRecord,
  type ShippingMethodMap,
  type ShopifyOrderForEccang,
} from "@/lib/eccang/mapping";
import { calculateProductCogsMatrix } from "@/lib/pricing/server";
import { parcelLead } from "@/lib/domain/pricing";
import { checkOrderLines, routeShopifyOrder } from "@/lib/eccang/line-routing-server";
import { packPieces } from "@/lib/products/extras";
import { createNotification } from "@/lib/notifications/server";
import { decryptShopifyToken } from "@/lib/shopify/crypto";
import { createFulfillmentForOrder } from "@/lib/shopify/admin-api";
import { checkDuplicateOrders, fulfilShippedExternalOrders } from "@/lib/eccang/duplicates-server";
import type { ProductRow } from "@/lib/products/types";

export const ECCANG_SHIPPING_METHODS_KEY = "eccang_shipping_methods";

/**
 * ECCANG imports the Shopify orders itself (store bound in the OMS): its own carrier rules,
 * labels, stock and Shopify fulfillment. The app only READS ECCANG (orders, billed weight,
 * fees, tracking, stock) for dashboards and invoices. ECCANG_PUSH_ORDERS=1 brings back the
 * old flow where the app pushes every new Shopify order (never both: duplicates).
 */
export function appPushesOrders() {
  return process.env.ECCANG_PUSH_ORDERS === "1";
}

/** Order statuses that still need polling (no tracking / not shipped yet). */
const OPEN_ORDER_STATUSES = ["pending", "C", "W", "H", "N", "P"];

function errorText(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}

async function notify(clientId: string, type: string, payload: Record<string, unknown>) {
  try {
    await createNotification({ clientId, type, payload, channels: ["in_app"] });
  } catch {
    // Best-effort.
  }
}

// --- Settings ------------------------------------------------------------------------

export async function getShippingMethodMap(): Promise<ShippingMethodMap> {
  const admin = createAdminClient();
  const { data } = await admin
    .from("pricing_meta")
    .select("value")
    .eq("key", ECCANG_SHIPPING_METHODS_KEY)
    .maybeSingle();
  return parseShippingMethodMap(data?.value);
}

export async function saveShippingMethodMap(map: ShippingMethodMap) {
  const admin = createAdminClient();
  const { error } = await admin
    .from("pricing_meta")
    .upsert({ key: ECCANG_SHIPPING_METHODS_KEY, value: JSON.stringify(map) }, { onConflict: "key" });
  if (error) throw error;
}

/** True when the client has the flag on, credentials and a warehouse — the gate for every hook. */
export async function isEccangActive(clientId: string) {
  if (!isEccangConfigured()) return { active: false as const, config: null };
  try {
    const config = await getCredentialsForClient(clientId);
    const active = config.enabled && Boolean(config.credentials) && Boolean(config.warehouseCode);
    return { active, config };
  } catch {
    return { active: false as const, config: null };
  }
}

// --- Products ------------------------------------------------------------------------

type EccangStamp = {
  pushed_at: string;
  sku: string;
  action: "createProduct" | "modifyProduct";
  error?: string | null;
};

async function stampProduct(product: ProductRow, stamp: Partial<EccangStamp> & { error?: string | null }) {
  const admin = createAdminClient();
  const quote = product.quote_json && typeof product.quote_json === "object" ? { ...product.quote_json } : {};
  const previous = (quote._eccang && typeof quote._eccang === "object" ? quote._eccang : {}) as Record<string, unknown>;
  await admin
    .from("products_cache")
    .update({ quote_json: { ...quote, _eccang: { ...previous, ...stamp } } })
    .eq("id", product.id)
    .eq("client_id", product.client_id);
}

/**
 * createProduct (verify=1), falling back to modifyProduct when the SKU already exists.
 * Stores the result on products_cache.quote_json._eccang {pushed_at, sku, action, error}.
 */
export async function pushProduct(clientId: string, product: ProductRow, config?: ClientEccangConfig) {
  // Shipping insurance, free shipping, protections: not goods, never a warehouse product.
  if (isServiceLine(product.title)) throw new Error("Ligne de service (assurance, livraison…) : pas de fiche ECCANG.");
  const cfg = config ?? (await getCredentialsForClient(clientId));
  const { credentials } = requireEccangClient(cfg);
  const payload = mapProductToEccang(product);
  let action: EccangStamp["action"] = "createProduct";
  try {
    try {
      await callEccang(credentials, "createProduct", payload);
    } catch (error) {
      if (error instanceof EccangApiError && isProductExistsError(error.errCode, error.errMessage)) {
        action = "modifyProduct";
        await callEccang(credentials, "modifyProduct", payload);
      } else {
        throw error;
      }
    }
  } catch (error) {
    const message = errorText(error, "ECCANG product push failed.");
    await stampProduct(product, { sku: payload.product_sku, error: message });
    throw error;
  }
  await stampProduct(product, {
    pushed_at: new Date().toISOString(),
    sku: payload.product_sku,
    action,
    error: null,
  });
  return { action, sku: payload.product_sku };
}

/** Pushes every product with a SKU in validated / in_production / in_stock. */
export async function pushValidatedProducts(clientId: string) {
  const cfg = await getCredentialsForClient(clientId);
  requireEccangClient(cfg);
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("products_cache")
    .select("*")
    .eq("client_id", clientId)
    .in("sourcing_status", ["validated", "in_production", "in_stock"])
    .not("sku", "is", null)
    .returns<ProductRow[]>();
  if (error) throw error;
  const result = { pushed: 0, failed: [] as Array<{ sku: string; error: string }> };
  for (const product of data ?? []) {
    try {
      await pushProduct(clientId, product, cfg);
      result.pushed += 1;
    } catch (err) {
      result.failed.push({ sku: product.sku ?? product.id, error: errorText(err, "push failed") });
    }
  }
  return result;
}

/** Hook: called after a quote is accepted. Never throws (the accept already succeeded). */
export async function pushProductIfEnabled(clientId: string, product: ProductRow) {
  const { active, config } = await isEccangActive(clientId);
  if (!active || !config || !product.sku || isServiceLine(product.title)) return null;
  try {
    return await pushProduct(clientId, product, config);
  } catch {
    return null;
  }
}

// --- Inventory -----------------------------------------------------------------------

/** getProductInventory for the client's warehouse → stock_cache (feeds restock alerts). */
export async function pullInventory(clientId: string, config?: ClientEccangConfig) {
  const cfg = config ?? (await getCredentialsForClient(clientId));
  const { credentials, warehouseCode } = requireEccangClient(cfg);
  const rows: EccangInventoryRow[] = [];
  for (let page = 1; page <= 50; page += 1) {
    const response = await callEccang<EccangInventoryRow[]>(credentials, "getProductInventory", {
      page,
      pageSize: 500,
      warehouse_code: warehouseCode,
    });
    const data = Array.isArray(response.data) ? response.data : [];
    rows.push(...data);
    const next = String(response.nextPage ?? "false").toLowerCase() === "true";
    if (!next || data.length === 0) break;
  }
  const upserts = mapInventoryToStock(clientId, rows, { warehouseCode });
  if (upserts.length > 0) {
    const admin = createAdminClient();
    const { error } = await admin.from("stock_cache").upsert(upserts, { onConflict: "client_id,sku" });
    if (error) throw error;
  }
  return { skus: upserts.length };
}

// --- Orders --------------------------------------------------------------------------

async function skuKnown(clientId: string, skus: string[]) {
  const admin = createAdminClient();
  const [{ data: maps }, { data: products }] = await Promise.all([
    admin.from("sku_maps").select("shopify_sku, eccang_sku").eq("client_id", clientId).in("shopify_sku", skus),
    admin.from("products_cache").select("sku, quote_json").eq("client_id", clientId).in("sku", skus),
  ]);
  const known = new Set<string>();
  const warehouse = new Map<string, string>();
  // Products sold as a set: the warehouse picks `pack_pieces` pieces per unit sold.
  const pieces = new Map<string, number>();
  for (const row of maps ?? []) {
    if (!row.shopify_sku) continue;
    known.add(row.shopify_sku);
    if (row.eccang_sku?.trim()) warehouse.set(row.shopify_sku, row.eccang_sku.trim());
  }
  for (const row of products ?? []) {
    if (!row.sku) continue;
    known.add(row.sku);
    const count = packPieces(row.quote_json as Record<string, unknown> | null);
    if (count > 1) pieces.set(row.sku, count);
  }
  return { known, unknown: skus.filter((sku) => !known.has(sku)), warehouse, pieces };
}

async function pickShippingMethod(clientId: string, order: ShopifyOrderForEccang, items: ReturnType<typeof orderLinesForEccang>) {
  // Voltship decides the line: cheapest line covering the postcode for the whole parcel.
  const routed = await routeShopifyOrder(clientId, order.shipping_address, items).catch(() => null);
  if (routed?.code) return routed;
  const map = await getShippingMethodMap();
  const country = (order.shipping_address?.country_code ?? "").toUpperCase();
  const admin = createAdminClient();
  // The parcel ships on the line of its most constraining item (battery > … > standard),
  // not on the first line's: load every SKU of the order and let that item lead.
  const skus = [...new Set(items.map((item) => item.product_sku).filter(Boolean))];
  const { data: rows } = await admin
    .from("products_cache")
    .select("*")
    .eq("client_id", clientId)
    .in("sku", skus)
    .returns<ProductRow[]>();
  const bySku = new Map((rows ?? []).map((row) => [row.sku, row]));
  const ordered = skus.map((sku) => bySku.get(sku)).filter((row): row is ProductRow => row != null);
  const product = parcelLead(ordered)?.lead ?? null;
  let carrier: string | null = null;
  let lineName: string | null = null;
  if (product && /^[A-Z]{2}$/.test(country)) {
    const quantity = items.reduce((sum, item) => sum + item.quantity, 0);
    try {
      const matrix = await calculateProductCogsMatrix(product, {
        markets: [country],
        quantities: [quantity],
      });
      const breakdown = matrix.markets[0]?.cells[0]?.breakdown ?? null;
      carrier = breakdown?.carrier ?? null;
      lineName = breakdown?.lineName ?? null;
    } catch {
      carrier = null;
    }
  }
  const code =
    resolveShippingMethod(map, carrier, lineName) ??
    resolveShippingMethod(map, `default:${country}`) ??
    resolveShippingMethod(map, "default");
  return { code, carrier, lineName };
}

/**
 * Shopify order → createOrder. Reference `VS-<client code>-<order number>`. Idempotent on
 * the reference (an order already pushed is only re-polled). When a SKU is unknown or the
 * shipping method cannot be mapped the order is NOT pushed and the client gets an in-app
 * notification.
 */
export async function pushOrder(
  clientId: string,
  order: ShopifyOrderForEccang,
  shop: { id: string; domain: string },
  config?: ClientEccangConfig,
  /** notify=false: automatic retry of a blocked order (the client was already told once). */
  options: { notify?: boolean } = {},
) {
  const shouldNotify = options.notify !== false;
  const cfg = config ?? (await getCredentialsForClient(clientId));
  const { credentials, warehouseCode } = requireEccangClient(cfg);
  const admin = createAdminClient();
  const orderNumber = orderNumberOf(order);
  const referenceNo = orderReferenceNo(cfg.clientCode, orderNumber);

  const { data: existing } = await admin
    .from("eccang_orders")
    .select("id, eccang_order_code, status")
    .eq("reference_no", referenceNo)
    .maybeSingle();
  if (existing?.eccang_order_code) {
    return { referenceNo, skipped: "already_pushed" as const };
  }

  // Effective SKU per variant, as decided from the catalogue (shared SKUs split by Voltship).
  const resolver = await loadVariantSkuResolver(shop.id);
  const items = orderLinesForEccang(order, resolver);
  const missing = orderLinesWithoutSku(order, resolver);
  const { unknown, warehouse, pieces } = items.length
    ? await skuKnown(clientId, items.map((item) => item.product_sku))
    : { unknown: [], warehouse: new Map<string, string>(), pieces: new Map<string, number>() };
  // A blocked order keeps the Shopify order (address + lines) so it can be pushed again once
  // the SKU / shipping method is fixed (cron + « Synchroniser maintenant »).
  const blocked = (error: string, extra: Record<string, unknown> = {}) =>
    admin.from("eccang_orders").upsert(
      {
        client_id: clientId,
        shop_id: shop.id,
        shopify_order_id: String(order.id),
        reference_no: referenceNo,
        status: "pending",
        error,
        last_payload: { shopify_order: order, ...extra },
        updated_at: new Date().toISOString(),
      },
      { onConflict: "reference_no" },
    );

  if (items.length === 0 || unknown.length > 0 || missing.length > 0) {
    const detail = [...unknown, ...missing].join(", ") || "—";
    await blocked(`SKU inconnu : ${detail}.`);
    if (shouldNotify) {
      await notify(clientId, "eccang_order_blocked", {
        message: `Commande ${order.name ?? orderNumber} non poussée à l'entrepôt : SKU inconnu (${detail}).`,
        referenceNo,
        shopifyOrderId: String(order.id),
        unknownSkus: [...unknown, ...missing],
      });
    }
    return { referenceNo, skipped: "unknown_sku" as const, unknown: [...unknown, ...missing] };
  }

  const method = await pickShippingMethod(clientId, order, items);
  if (!method.code) {
    const label = method.carrier ? `${method.carrier}${method.lineName ? ` · ${method.lineName}` : ""}` : "aucun transporteur";
    await blocked(`Aucune méthode d'expédition ECCANG pour ${label}.`);
    if (shouldNotify) {
      await notify(clientId, "eccang_order_blocked", {
        message: `Commande ${order.name ?? orderNumber} non poussée : méthode d'expédition ECCANG non mappée (${label}).`,
        referenceNo,
        shopifyOrderId: String(order.id),
      });
    }
    return { referenceNo, skipped: "no_shipping_method" as const };
  }

  const payload = mapShopifyOrderToEccang(order, {
    referenceNo,
    warehouseCode,
    shippingMethod: method.code,
    shopDomain: shop.domain,
    items: toWarehouseItems(items, warehouse, pieces),
  });
  const now = new Date().toISOString();
  try {
    const response = await callEccang<unknown>(credentials, "createOrder", payload);
    const orderCode = responseCode(response, "order_code");
    const tracking = responseCode(response, "tracking_no");
    const { error } = await admin.from("eccang_orders").upsert(
      {
        client_id: clientId,
        shop_id: shop.id,
        shopify_order_id: String(order.id),
        reference_no: referenceNo,
        eccang_order_code: orderCode,
        status: "C",
        tracking_no: tracking,
        shipping_method: method.code,
        carrier_code: method.carrier,
        error: null,
        pushed_at: now,
        updated_at: now,
      },
      { onConflict: "reference_no" },
    );
    if (error) throw error;
    return { referenceNo, orderCode, skipped: null };
  } catch (error) {
    const message = errorText(error, "ECCANG createOrder failed.");
    await admin.from("eccang_orders").upsert(
      {
        client_id: clientId,
        shop_id: shop.id,
        shopify_order_id: String(order.id),
        reference_no: referenceNo,
        status: "pending",
        shipping_method: method.code,
        error: message,
        last_payload: { shopify_order: order },
        updated_at: now,
      },
      { onConflict: "reference_no" },
    );
    throw error;
  }
}

/** Blocked orders older than this are left alone (handled by hand). */
const RETRY_WINDOW_DAYS = 14;

/**
 * Orders that were never accepted by ECCANG (unknown SKU, unmapped shipping method, API
 * error) are pushed again with the Shopify order kept on the row. No new notification.
 */
export async function retryBlockedOrders(clientId: string, config?: ClientEccangConfig) {
  const cfg = config ?? (await getCredentialsForClient(clientId));
  const admin = createAdminClient();
  const since = new Date(Date.now() - RETRY_WINDOW_DAYS * 86_400_000).toISOString();
  const { data: rows } = await admin
    .from("eccang_orders")
    .select("reference_no, shop_id, last_payload")
    .eq("client_id", clientId)
    .eq("status", "pending")
    .is("eccang_order_code", null)
    .gte("created_at", since)
    .order("created_at")
    .limit(100);
  const shopIds = [...new Set((rows ?? []).map((row) => row.shop_id).filter((id): id is string => !!id))];
  const { data: shops } = shopIds.length
    ? await admin.from("shops").select("id, shopify_domain").in("id", shopIds)
    : { data: [] as Array<{ id: string; shopify_domain: string }> };
  const domainOf = new Map((shops ?? []).map((shop) => [shop.id, shop.shopify_domain]));
  let pushed = 0;
  let stillBlocked = 0;
  for (const row of rows ?? []) {
    const payload = row.last_payload as { shopify_order?: ShopifyOrderForEccang } | null;
    const order = payload?.shopify_order;
    const domain = row.shop_id ? domainOf.get(row.shop_id) : undefined;
    if (!order || !row.shop_id || !domain) continue;
    try {
      const result = await pushOrder(clientId, order, { id: row.shop_id, domain }, cfg, { notify: false });
      if (result.skipped) stillBlocked += 1;
      else pushed += 1;
    } catch {
      stillBlocked += 1;
    }
  }
  return { pushed, stillBlocked };
}

/** Hook for the Shopify orders webhook (off unless ECCANG_PUSH_ORDERS=1). Never throws. */
export async function pushOrderIfEnabled(
  clientId: string,
  order: ShopifyOrderForEccang & { cancelled_at?: string | null },
  shop: { id: string; domain: string },
) {
  if (!appPushesOrders() || order.cancelled_at) return null;
  const { active, config } = await isEccangActive(clientId);
  if (!active || !config) return null;
  try {
    return await pushOrder(clientId, order, shop, config);
  } catch {
    return null;
  }
}

async function fulfilShopifyOrder(row: {
  shop_id: string | null;
  shopify_order_id: string | null;
  tracking_no: string | null;
  carrier_code: string | null;
}) {
  if (!row.shop_id || !row.shopify_order_id || !row.tracking_no) return false;
  const admin = createAdminClient();
  const { data: shop } = await admin
    .from("shops")
    .select("shopify_domain, access_token_encrypted, status")
    .eq("id", row.shop_id)
    .maybeSingle();
  if (!shop || shop.status !== "active" || !shop.access_token_encrypted) return false;
  const token = decryptShopifyToken(shop.access_token_encrypted);
  await createFulfillmentForOrder(shop.shopify_domain, token, row.shopify_order_id, {
    number: row.tracking_no,
    company: row.carrier_code,
  });
  return true;
}

/**
 * getOrderByRefCode → eccang_orders (status, tracking, carrier, order_weight → billed
 * weight, fees). When a tracking number appears and the shop is active, the Shopify
 * fulfillment is created once (fulfilled_at).
 */
export async function pullOrderStatus(clientId: string, referenceNo: string, config?: ClientEccangConfig) {
  const cfg = config ?? (await getCredentialsForClient(clientId));
  const { credentials } = requireEccangClient(cfg);
  const admin = createAdminClient();
  const { data: row } = await admin
    .from("eccang_orders")
    .select("id, shop_id, shopify_order_id, tracking_no, carrier_code, fulfilled_at, status")
    .eq("client_id", clientId)
    .eq("reference_no", referenceNo)
    .maybeSingle();
  if (!row) throw new Error(`Unknown ECCANG order ${referenceNo}.`);

  const response = await callEccang<EccangOrderRecord | EccangOrderRecord[]>(
    credentials,
    "getOrderByRefCode",
    { reference_no: referenceNo },
  );
  const record = Array.isArray(response.data) ? response.data[0] : response.data;
  if (!record) throw new Error(`ECCANG returned no order for ${referenceNo}.`);
  const update = mapOrderStatusToRow(record);
  const { error } = await admin.from("eccang_orders").update(update).eq("id", row.id);
  if (error) throw error;

  let fulfilled = false;
  if (update.tracking_no && !row.fulfilled_at) {
    try {
      fulfilled = await fulfilShopifyOrder({
        shop_id: row.shop_id,
        shopify_order_id: row.shopify_order_id,
        tracking_no: update.tracking_no,
        carrier_code: update.carrier_code,
      });
      if (fulfilled) {
        await admin.from("eccang_orders").update({ fulfilled_at: new Date().toISOString() }).eq("id", row.id);
      }
    } catch (fulfilError) {
      await admin
        .from("eccang_orders")
        .update({ error: `Shopify: ${errorText(fulfilError, "fulfillment failed")}` })
        .eq("id", row.id);
    }
    if (!row.tracking_no) {
      await notify(clientId, "eccang_shipped", {
        message: `Commande ${referenceNo} expédiée · ${update.carrier_code ?? "transporteur"} ${update.tracking_no}.`,
        referenceNo,
        trackingNo: update.tracking_no,
      });
    }
  }
  return { status: update.status, trackingNo: update.tracking_no, fulfilled };
}

/** Polls every pushed order that has no tracking / is not shipped yet. */
export async function pullPendingOrders(clientId: string, config?: ClientEccangConfig) {
  const cfg = config ?? (await getCredentialsForClient(clientId));
  const admin = createAdminClient();
  const { data: rows } = await admin
    .from("eccang_orders")
    .select("reference_no, status, tracking_no")
    .eq("client_id", clientId)
    .not("eccang_order_code", "is", null)
    .or(`tracking_no.is.null,status.in.(${OPEN_ORDER_STATUSES.join(",")})`)
    .order("created_at", { ascending: false })
    .limit(200);
  const result = { polled: 0, failed: 0 };
  for (const row of rows ?? []) {
    try {
      await pullOrderStatus(clientId, row.reference_no, cfg);
      result.polled += 1;
    } catch {
      result.failed += 1;
    }
  }
  return result;
}

// --- Orders ECCANG created itself (Shopify store bound in the OMS, UI, client API key) ---

/** getOrderList pages of 100 per run (7 days of a ~600 orders/day client fits). */
const MAX_ORDER_LIST_PAGES = 60;

async function upsertExternalOrders(clientId: string, records: EccangOrderRecord[]) {
  const rows = records
    .filter((record) => !isVoltshipOrderReference(record.reference_no))
    .map((record) => mapExternalOrderToRow(clientId, record))
    .filter((row): row is NonNullable<typeof row> => row !== null);
  if (rows.length === 0) return 0;
  const admin = createAdminClient();
  for (let i = 0; i < rows.length; i += 200) {
    const { error } = await admin
      .from("eccang_orders")
      .upsert(rows.slice(i, i + 200), { onConflict: "reference_no" });
    if (error) throw error;
  }
  return rows.length;
}

/**
 * getOrderList (modified in the last `days`) → every order of this client's ECCANG
 * account. Orders we pushed (VS-…) are refreshed by pullPendingOrders; the others —
 * imported by ECCANG from the client's Shopify store, or created in the ECCANG UI / with
 * the client's API key — are stored with source "external" so Voltship sees and bills them.
 */
export async function pullAllOrders(clientId: string, config?: ClientEccangConfig, options: { days?: number } = {}) {
  const cfg = config ?? (await getCredentialsForClient(clientId));
  const { credentials } = requireEccangClient(cfg);
  let days = options.days;
  if (days == null) {
    const admin = createAdminClient();
    const { count } = await admin
      .from("eccang_orders")
      .select("id", { count: "exact", head: true })
      .eq("client_id", clientId)
      .eq("source", "external");
    // Every Shopify order now lands here: short window every 15 min, a 7-day catch-up once
    // a night (01:00-01:14 UTC), 90 days on the very first run.
    const now = new Date();
    const nightly = now.getUTCHours() === 1 && now.getUTCMinutes() < 15;
    days = count ? (nightly ? 7 : 2) : 90;
  }
  const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 19).replace("T", " ");
  const records: EccangOrderRecord[] = [];
  for (let page = 1; page <= MAX_ORDER_LIST_PAGES; page += 1) {
    const response = await callEccang<EccangOrderRecord[]>(credentials, "getOrderList", {
      page,
      pageSize: 100,
      modify_date_from: since,
    });
    const data = Array.isArray(response.data) ? response.data : [];
    records.push(...data);
    const next = String(response.nextPage ?? "false").toLowerCase() === "true";
    if (!next || data.length === 0) break;
  }
  const imported = await upsertExternalOrders(clientId, records);
  return { seen: records.length, imported };
}

/** True when the reference belongs to an order we pushed (row already in eccang_orders). */
export async function isOwnEccangOrder(clientId: string, referenceNo: string) {
  const admin = createAdminClient();
  const { data } = await admin
    .from("eccang_orders")
    .select("id")
    .eq("client_id", clientId)
    .eq("reference_no", referenceNo)
    .maybeSingle();
  return Boolean(data);
}

/** Callback for an order we did not push: fetch it and store it as external. */
export async function importExternalOrder(clientId: string, referenceNo: string, config?: ClientEccangConfig) {
  const cfg = config ?? (await getCredentialsForClient(clientId));
  const { credentials } = requireEccangClient(cfg);
  const response = await callEccang<EccangOrderRecord | EccangOrderRecord[]>(
    credentials,
    "getOrderByRefCode",
    { reference_no: referenceNo },
  );
  const record = Array.isArray(response.data) ? response.data[0] : response.data;
  if (!record) return 0;
  return upsertExternalOrders(clientId, [record]);
}

// --- ASN / inbound -------------------------------------------------------------------

async function upsertAsnRows(clientId: string, asns: EccangAsnRecord[]) {
  if (asns.length === 0) return 0;
  const admin = createAdminClient();
  const rows = asns.map((asn) => mapAsnToInbound(clientId, asn)).filter((row) => row.reference_no);
  if (rows.length === 0) return 0;
  // Keep product_id when we created the ASN ourselves (restock flow).
  const { error } = await admin
    .from("inbound_cache")
    .upsert(rows, { onConflict: "client_id,reference_no" });
  if (error) throw error;
  return rows.length;
}

/** getAsnList (last 180 days, modified) → inbound_cache. */
export async function pullAsn(clientId: string, config?: ClientEccangConfig, referenceNo?: string) {
  const cfg = config ?? (await getCredentialsForClient(clientId));
  const { credentials } = requireEccangClient(cfg);
  const asns: EccangAsnRecord[] = [];
  const since = new Date(Date.now() - 180 * 86400000).toISOString().slice(0, 19).replace("T", " ");
  for (let page = 1; page <= 25; page += 1) {
    const response = await callEccang<EccangAsnRecord[]>(credentials, "getAsnList", {
      page,
      pageSize: 20,
      ...(referenceNo ? { reference_no: referenceNo } : { create_date_from: since }),
    });
    const data = Array.isArray(response.data) ? response.data : [];
    asns.push(...data);
    const next = String(response.nextPage ?? "false").toLowerCase() === "true";
    if (!next || data.length === 0 || referenceNo) break;
  }
  const count = await upsertAsnRows(clientId, asns);
  return { asns: count };
}

/**
 * createAsn from a restock request (verify=1, income_type 0 = delivered to the warehouse).
 * Returns the receiving_code and stores the row in inbound_cache (status announced).
 */
export async function createAsnForRestock(
  clientId: string,
  productId: string,
  qty: number,
  trackingNo?: string | null,
  config?: ClientEccangConfig,
) {
  const cfg = config ?? (await getCredentialsForClient(clientId));
  const { credentials, warehouseCode } = requireEccangClient(cfg);
  const admin = createAdminClient();
  const { data: product } = await admin
    .from("products_cache")
    .select("*")
    .eq("id", productId)
    .eq("client_id", clientId)
    .maybeSingle<ProductRow>();
  if (!product?.sku) throw new Error("Product has no SKU — cannot create an inbound notice.");
  if (!Number.isInteger(qty) || qty <= 0) throw new Error("Quantity must be a positive integer.");
  const referenceNo = asnReferenceNo(cfg.clientCode);
  const payload = {
    reference_no: referenceNo,
    warehouse_code: warehouseCode,
    income_type: 0,
    receiving_desc: `Voltship restock · ${product.title}`.slice(0, 255),
    verify: 1,
    ...(trackingNo?.trim() ? { tracking_number: trackingNo.trim().slice(0, 200) } : {}),
    items: [{ product_sku: product.sku, quantity: qty, box_no: 1 }],
  };
  const response = await callEccang<unknown>(credentials, "createAsn", payload);
  const receivingCode = responseCode(response, "receiving_code");
  const now = new Date().toISOString();
  const { error } = await admin.from("inbound_cache").upsert(
    {
      client_id: clientId,
      product_id: productId,
      reference_no: referenceNo,
      eccang_asn_code: receivingCode,
      eccang_ref: receivingCode,
      eccang_status: "C",
      status: "announced",
      qty_announced: qty,
      items_json: [{ sku: product.sku, qty, received: 0, putaway: 0 }],
      tracking_no: trackingNo?.trim() || null,
      updated_at: now,
    },
    { onConflict: "client_id,reference_no" },
  );
  if (error) throw error;
  return { referenceNo, receivingCode };
}

/** Hook for requestRestockAction. Never throws. */
export async function createAsnIfEnabled(clientId: string, productId: string, qty: number | null) {
  if (!qty || !Number.isInteger(qty) || qty <= 0) return null;
  const { active, config } = await isEccangActive(clientId);
  if (!active || !config) return null;
  try {
    return await createAsnForRestock(clientId, productId, qty, null, config);
  } catch (error) {
    await notify(clientId, "eccang_asn_failed", {
      message: `Avis de réception non créé dans l'entrepôt : ${errorText(error, "erreur ECCANG")}.`,
      productId,
    });
    return null;
  }
}

// --- Full sync (cron + "Synchroniser maintenant") --------------------------------------

export async function syncClient(clientId: string) {
  const admin = createAdminClient();
  const cfg = await getCredentialsForClient(clientId);
  const summary = {
    inventory: 0,
    orders: 0,
    externalOrders: 0,
    asns: 0,
    retried: 0,
    /** Parcels on a dearer line than planned (and the extra carrier cost, RMB) in this run. */
    lines: { checked: 0, moreExpensive: 0, extraRmb: 0 },
    /** Same Shopify order twice in ECCANG (anti-doublon) and Shopify fulfillments sent. */
    duplicates: { groups: 0, toCancel: 0, shippedTwice: 0, cancelled: 0 },
    shopifyFulfilled: 0,
    errors: [] as string[],
  };
  try {
    requireEccangClient(cfg);
    const steps: Array<[string, () => Promise<void>]> = [
      ...(appPushesOrders()
        ? ([
            ["blocked orders", async () => void (summary.retried = (await retryBlockedOrders(clientId, cfg)).pushed)],
          ] as Array<[string, () => Promise<void>]>)
        : []),
      ["inventory", async () => void (summary.inventory = (await pullInventory(clientId, cfg)).skus)],
      ["orders", async () => void (summary.orders = (await pullPendingOrders(clientId, cfg)).polled)],
      ["external orders", async () => void (summary.externalOrders = (await pullAllOrders(clientId, cfg)).imported)],
      ["duplicates", async () => void (summary.duplicates = await checkDuplicateOrders(clientId, cfg))],
      [
        "shopify fulfilment",
        async () => void (summary.shopifyFulfilled = (await fulfilShippedExternalOrders(clientId)).fulfilled),
      ],
      ["asn", async () => void (summary.asns = (await pullAsn(clientId, cfg)).asns)],
      [
        "line check",
        async () => {
          const lines = await checkOrderLines(clientId);
          summary.lines = { checked: lines.checked, moreExpensive: lines.moreExpensive, extraRmb: lines.extraRmb };
        },
      ],
    ];
    for (const [name, step] of steps) {
      try {
        await step();
      } catch (error) {
        summary.errors.push(`${name}: ${errorText(error, "failed")}`);
      }
    }
  } catch (error) {
    summary.errors.push(errorText(error, "ECCANG sync failed."));
  }
  await admin
    .from("clients")
    .update({
      eccang_last_sync_at: new Date().toISOString(),
      eccang_sync_error: summary.errors.length ? summary.errors.join(" | ").slice(0, 1000) : null,
    })
    .eq("id", clientId);
  return summary;
}

export async function listEccangEnabledClientIds() {
  const admin = createAdminClient();
  const { data } = await admin
    .from("clients")
    .select("id")
    .eq("eccang_enabled", true)
    .not("eccang_app_key", "is", null);
  return (data ?? []).map((row) => row.id as string);
}

export async function syncAllEccangClients() {
  const ids = await listEccangEnabledClientIds();
  const results: Record<string, Awaited<ReturnType<typeof syncClient>>> = {};
  for (const id of ids) results[id] = await syncClient(id);
  return { clients: ids.length, results };
}

/** Resolves a client from the appKey ECCANG sends in callbacks. */
export async function findClientByAppKey(appKey: string) {
  const admin = createAdminClient();
  const { data } = await admin
    .from("clients")
    .select("id, eccang_enabled")
    .eq("eccang_app_key", appKey)
    .maybeSingle();
  return data?.id ?? null;
}

export type { EccangCredentials };
