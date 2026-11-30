import { expect, test } from "vitest";
import { detectOrderAnomalies } from "./anomalies";

const base = { total: 40, gross: 40, discounts: 0, units: 2 };

test("ligne physique sans SKU : alerte", () => {
  const out = detectOrderAnomalies({
    ...base,
    lines: [
      { title: "Belorna Pistola Anti-Odori", sku: "IT-PISTOLA-ANTI", quantity: 1, price: 20 },
      { title: "3 Ricariche — Lavanda", sku: "", quantity: 1, price: 20 },
    ],
  });
  expect(out.reasons).toContain("missing_sku");
  expect(out.details.missing_sku_lines).toEqual(["3 Ricariche — Lavanda"]);
});

test("assurance / livraison sans SKU : pas d'alerte", () => {
  const out = detectOrderAnomalies({
    ...base,
    lines: [
      { title: "Pistola", sku: "IT-PISTOLA-ANTI", quantity: 1, price: 20 },
      { title: "Versandschutz", sku: null, quantity: 1, price: 2 },
      { title: "Spedizione gratuita", sku: "", quantity: 1, price: 0, requires_shipping: false },
    ],
  });
  expect(out.reasons).not.toContain("missing_sku");
});

test("lignes sans champ sku (anciennes données) : pas d'alerte", () => {
  const out = detectOrderAnomalies({ ...base, lines: [{ title: "Pistola", quantity: 2, price: 20 }] });
  expect(out.reasons).not.toContain("missing_sku");
});
