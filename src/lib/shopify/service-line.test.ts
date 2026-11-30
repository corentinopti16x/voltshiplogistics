import { expect, test } from "vitest";
import { isServiceLine } from "./sku-fix-core";
test("service", () => {
  expect(isServiceLine("Versandschutz")).toBe(true);
  expect(isServiceLine("Spedizione gratuita")).toBe(true);
  expect(isServiceLine("Coffret cadeau LIORA")).toBe(false);
  expect(isServiceLine("LED Drawing Board")).toBe(false);
});
