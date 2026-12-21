import { describe, expect, it } from "vitest";
import { fillLine, parseInvoiceJson } from "../lib/server/invoice-extract";

describe("invoice line extraction", () => {
  it("keeps quantity and unit price per line, filling the third figure from the other two", () => {
    const x = parseInvoiceJson(
      JSON.stringify({
        supplier: "Nairobi Dental Supplies Ltd",
        lines: [
          { description: "Nitrile gloves (box of 100)", quantity: 10, unit_price: "850.00", amount: "8,500.00" },
          { description: "Composite resin kit", quantity: "2", unit_price: 6200, amount: null },
          { description: "Delivery", amount: 35 },
        ],
      }),
    );
    expect(x.lines).toEqual([
      { description: "Nitrile gloves (box of 100)", quantity: 10, unitPrice: 850, amount: 8500 },
      { description: "Composite resin kit", quantity: 2, unitPrice: 6200, amount: 12400 },
      { description: "Delivery", quantity: null, unitPrice: null, amount: 35 },
    ]);
  });

  it("derives the unit price from quantity and amount; ignores a zero or negative quantity", () => {
    expect(fillLine({ description: "a", quantity: 4, amount: 10 })).toMatchObject({ unitPrice: 2.5 });
    expect(fillLine({ description: "a", quantity: null, unitPrice: null, amount: 10 })).toMatchObject({
      quantity: null,
    });
    expect(parseInvoiceJson('{"lines":[{"description":"a","quantity":0,"amount":5}]}').lines[0]?.quantity).toBeNull();
  });
});
