"use server";

import { revalidatePath } from "next/cache";
import { getAuthContext } from "@/lib/auth/context";
import { createAdminClient } from "@/lib/supabase/admin";
import { todayIso } from "@/lib/domain/pricing";
import {
  BILLED_WEIGHT_FORM_ROWS,
  BILLED_WEIGHT_MAX_QTY,
  billedWeightEntries,
  mergeBilledWeights,
  parseBilledWeightKg,
} from "@/lib/products/extras";
import { createNotification } from "@/lib/notifications/server";

function formatKg(grams: number) {
  return `${(grams / 1000).toLocaleString("fr-FR", { maximumFractionDigits: 3 })} kg`;
}

/**
 * « Poids facturé par le transporteur » : for a quantity of this product, the weight the
 * carrier really bills (parcel shipped « au volume »). The COGS of that quantity is then
 * priced at this weight everywhere (fiche, matrice, fiche client, facturation). Empty
 * weight = row removed, the computed weight applies again. The client is notified of
 * every change, with the new billed weight.
 */
export async function saveBilledWeightsAction(formData: FormData): Promise<void> {
  const ctx = await getAuthContext();
  if (!ctx || (ctx.role !== "sourcer" && ctx.role !== "voltship_admin")) {
    throw new Error("Sourcer access required.");
  }
  const productId = String(formData.get("product_id") ?? "");
  if (!productId) throw new Error("Produit introuvable.");

  const rows: Array<{ quantity: number; weightG: number; note: string | null }> = [];
  const seen = new Set<number>();
  for (let index = 0; index < BILLED_WEIGHT_FORM_ROWS; index += 1) {
    const qtyRaw = String(formData.get(`row${index}_qty`) ?? "").trim();
    const kgRaw = formData.get(`row${index}_kg`);
    const noteRaw = String(formData.get(`row${index}_note`) ?? "").trim();
    if (!qtyRaw && !String(kgRaw ?? "").trim()) continue;
    const quantity = Number(qtyRaw);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > BILLED_WEIGHT_MAX_QTY) {
      throw new Error(`Quantité invalide : « ${qtyRaw || "vide"} » (1 à ${BILLED_WEIGHT_MAX_QTY}).`);
    }
    const weightG = parseBilledWeightKg(kgRaw);
    if (weightG == null) continue; // empty weight = remove this quantity
    if (Number.isNaN(weightG)) throw new Error(`Poids invalide pour ×${quantity} : écris-le en kg, ex. 2,1.`);
    if (seen.has(quantity)) throw new Error(`La quantité ×${quantity} est saisie deux fois.`);
    seen.add(quantity);
    rows.push({ quantity, weightG, note: noteRaw ? noteRaw.slice(0, 200) : null });
  }

  const admin = createAdminClient();
  const { data: product } = await admin
    .from("products_cache")
    .select("id, client_id, title, quote_json")
    .eq("id", productId)
    .maybeSingle();
  if (!product) throw new Error("Produit introuvable.");
  const quote = (product.quote_json && typeof product.quote_json === "object" ? product.quote_json : {}) as Record<
    string,
    unknown
  >;
  const previous = billedWeightEntries(quote);
  const { map, changed } = mergeBilledWeights(previous, rows, todayIso());
  if (changed.length === 0) return;

  const { billed_weight_by_qty: _old, ...rest } = quote;
  void _old;
  const next = Object.keys(map).length > 0 ? { ...rest, billed_weight_by_qty: map } : rest;
  const { error } = await admin.from("products_cache").update({ quote_json: next }).eq("id", productId);
  if (error) throw new Error(error.message);

  // Tell the client why the price of these quantities moved.
  const now = new Map(rows.map((row) => [row.quantity, row.weightG]));
  const parts = changed.map((quantity) => {
    const grams = now.get(quantity);
    return grams != null
      ? `×${quantity} : colis facturé ${formatKg(grams)} par le transporteur (carton au volume)`
      : `×${quantity} : retour au poids réel`;
  });
  await createNotification({
    clientId: product.client_id,
    type: "product_note",
    channels: ["in_app"],
    payload: {
      productId: product.id,
      productTitle: product.title,
      message: `Prix transport mis à jour sur ${product.title} — ${parts.join(" ; ")}.`,
    },
  }).catch(() => null);

  revalidatePath("/[locale]/sourcer/[id]", "page");
  revalidatePath("/[locale]/admin/margin", "layout");
  revalidatePath(`/[locale]/products/${productId}`, "page");
}
