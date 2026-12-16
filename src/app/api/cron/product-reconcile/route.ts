import { validCronRequest } from "@/lib/integrations/webhook-events";
import { reconcileAllClients } from "@/lib/shopify/sync";
import { autoWriteMissingSkus } from "@/lib/shopify/sku-fix";
import { importOrderOnlySkus } from "@/lib/shopify/order-only-skus";

export const maxDuration = 300;

/**
 * Every 10 min: Shopify listings sharing a SKU → one Voltship product; duplicates merged.
 * Then a SKU is written on Shopify for every new variant without one (see autoWriteMissingSkus).
 * First, any SKU sold on recent orders without a Voltship product gets one (importOrderOnlySkus).
 */
async function run(request: Request) {
  if (!validCronRequest(request)) {
    return Response.json({ error: "Unauthorized." }, { status: 401 });
  }
  try {
    let orderOnly: Awaited<ReturnType<typeof importOrderOnlySkus>> | { error: string };
    try {
      orderOnly = await importOrderOnlySkus();
    } catch (error) {
      orderOnly = { error: error instanceof Error ? error.message : "Order-only SKUs failed." };
    }
    const clients = await reconcileAllClients();
    let skus: Awaited<ReturnType<typeof autoWriteMissingSkus>> | { error: string };
    try {
      skus = await autoWriteMissingSkus();
    } catch (error) {
      skus = { error: error instanceof Error ? error.message : "Auto SKU failed." };
    }
    return Response.json({ ok: true, orderOnly, clients, skus });
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : "Product reconcile failed." },
      { status: 500 },
    );
  }
}

export const GET = run;
export const POST = run;
