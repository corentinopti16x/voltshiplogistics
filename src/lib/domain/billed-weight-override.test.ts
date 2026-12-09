import { describe, expect, it } from "vitest";
import { billedWeightG, calculateCogs, type RateCell } from "./pricing";
import {
  billedWeightEntries,
  billedWeightOverrides,
  mergeBilledWeights,
  parcelExtras,
  parseBilledWeightKg,
} from "../products/extras";

const cell = (weightMinG: number, weightMaxG: number, price: number): RateCell => ({
  gridVersion: "2026-12-07.1",
  carrier: "Tongyou",
  lineName: "TK特货",
  destination: "DE",
  channel: "standard",
  weightMinG,
  weightMaxG,
  price,
});
const cells = [cell(0, 500, 5), cell(501, 1500, 9), cell(1501, 2500, 14)];

const base = { clientPrice: 2, weightG: 240, channel: "standard" as const, destination: "DE", cells };

describe("billed weight entered by hand (colis au volume)", () => {
  it("prices the listed quantity at the entered weight, others at the actual weight", () => {
    const overrides = { 5: 2100 };
    const five = calculateCogs({ ...base, quantity: 5, billedWeightByQty: overrides });
    const one = calculateCogs({ ...base, quantity: 1, billedWeightByQty: overrides });
    expect(five?.billedWeightG).toBe(2100);
    expect(five?.billedWeightManual).toBe(true);
    expect(five?.shippingBase).toBe(14);
    expect(five?.weightG).toBe(1200); // actual parcel (no packaging ladder here) stays visible
    expect(one?.billedWeightManual).toBeUndefined();
    expect(one?.shippingBase).toBe(5);
  });

  it("without an entry nothing changes", () => {
    const five = calculateCogs({ ...base, quantity: 5 });
    expect(five?.shippingBase).toBe(9);
    expect(five?.billedWeightManual).toBeUndefined();
  });

  it("keeps the USA 50 g minimum", () => {
    expect(billedWeightG({ actualG: 20, carrier: "Tongyou", destination: "US", overrideG: 30 })).toBe(50);
    expect(billedWeightG({ actualG: 20, carrier: "Tongyou", destination: "DE", overrideG: 1130 })).toBe(1130);
  });
});

describe("quote_json.billed_weight_by_qty", () => {
  const quote = { billed_weight_by_qty: { "5": { g: 2100, at: "2026-12-09", note: "61×19×15" }, "3": 1200, x: 5, "2": { g: -1 } } };

  it("parses valid entries, sorted", () => {
    expect(billedWeightEntries(quote)).toEqual([
      { quantity: 3, weightG: 1200, at: null, note: null },
      { quantity: 5, weightG: 2100, at: "2026-12-09", note: "61×19×15" },
    ]);
    expect(billedWeightOverrides(quote)).toEqual({ 3: 1200, 5: 2100 });
    expect(billedWeightOverrides({})).toBeNull();
  });

  it("is passed to the pricing engine with the parcel extras", () => {
    const extras = parcelExtras(quote, { fx_rmb_per_eur: 7.5, packaging_ladder: [] });
    expect(extras.billedWeightByQty).toEqual({ 3: 1200, 5: 2100 });
  });

  it("reads kg typed in the form", () => {
    expect(parseBilledWeightKg("2,1")).toBe(2100);
    expect(parseBilledWeightKg(" 1.13 ")).toBe(1130);
    expect(parseBilledWeightKg("")).toBeNull();
    expect(Number.isNaN(parseBilledWeightKg("abc"))).toBe(true);
    expect(Number.isNaN(parseBilledWeightKg("0"))).toBe(true);
  });

  it("keeps the date of unchanged rows and reports what changed", () => {
    const previous = billedWeightEntries(quote);
    const { map, changed } = mergeBilledWeights(
      previous,
      [
        { quantity: 5, weightG: 2100, note: "61×19×15" },
        { quantity: 12, weightG: 1550, note: null },
      ],
      "2026-12-10",
    );
    expect(map["5"].at).toBe("2026-12-09");
    expect(map["12"]).toEqual({ g: 1550, at: "2026-12-10" });
    expect(changed).toEqual([3, 12]);
  });
});
