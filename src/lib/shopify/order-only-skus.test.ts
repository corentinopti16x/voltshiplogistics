import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));
import { findOrderOnlySkus } from "./order-only-skus";

const order = (date: string, lines: Array<{ sku?: string; title?: string }>, client = "c1") => ({
  client_id: client,
  shop_id: "s1",
  order_date: date,
  line_items_json: lines,
});

describe("SKU vendus sans fiche", () => {
  it("trouve la pochette hors catalogue, ignore les SKU connus et l'assurance", () => {
    const known = new Map([["c1", new Set(["LNG-WINEFLASK-SEA"])]]);
    const found = findOrderOnlySkus(
      [
        order("2026-12-06", [{ sku: "LNG-WINEFLASK-SEA", title: "Flask" }, { sku: "LNG-FLASK-POUCH-1", title: "Carry Pouch" }]),
        order("2026-12-10", [{ sku: "lng-flask-pouch-1", title: "Carry Pouch" }, { sku: "INSURE01", title: "Shipping Protection" }]),
        order("2026-12-11", [{ sku: "", title: "Sans SKU" }]),
      ],
      known,
    );
    expect(found).toEqual([
      { clientId: "c1", shopId: "s1", sku: "LNG-FLASK-POUCH-1", title: "Carry Pouch", orders: 2, firstDate: "2026-12-06" },
    ]);
  });

  it("un SKU connu chez un autre client reste à créer pour ce client", () => {
    const known = new Map([["c2", new Set(["X-1"])]]);
    expect(findOrderOnlySkus([order("2026-12-12", [{ sku: "X-1", title: "X" }])], known)).toHaveLength(1);
  });
});
