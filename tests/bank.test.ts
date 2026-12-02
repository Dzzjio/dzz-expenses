import { describe, expect, test } from "bun:test";

import {
  expenseDescription,
  findDuplicate,
  guessCategory,
  merchantKey,
  syncedAgo,
} from "../src/lib/bank";

describe("merchantKey", () => {
  test("normalizes Revolut shop names", () => {
    expect(merchantKey("Billa 168")).toBe("billa");
    expect(merchantKey("Nyx*cccoffeesro")).toBe("cccoffeesro");
    expect(merchantKey("Coca-Cola 1802696015")).toBe("coca-cola");
    expect(merchantKey("Albert Vam Dekuje")).toBe("albert vam dekuje");
    expect(merchantKey("  Ntk ")).toBe("ntk");
  });

  test("ignores case differences between payments at the same shop", () => {
    expect(merchantKey("Kebab-Tacos Dejvicka")).toBe(merchantKey("Kebab-tacos Dejvicka"));
  });
});

describe("guessCategory", () => {
  const memory = new Map([
    ["billa", "c1"],
    ["wolt", "c9"],
  ]);
  const ids = new Set(["c1", "c2"]);

  test("uses the category last chosen for that shop", () => {
    expect(guessCategory("Billa 168", memory, ids)).toBe("c1");
  });

  test("a new shop has no guess", () => {
    expect(guessCategory("Tiger", memory, ids)).toBeNull();
  });

  test("guessCategory ignores deleted categories", () => {
    expect(guessCategory("Wolt", memory, ids)).toBeNull();
  });
});

describe("findDuplicate", () => {
  const exp = (id: string, amount: number, expense_date: string) => ({ id, amount, expense_date });
  const row = { amount: 9.99, paid_on: "2026-12-01" };
  const none = new Set<string>();

  test("matches a hand-logged expense with a slightly different amount", () => {
    expect(findDuplicate(row, [exp("e1", 10, "2026-12-01")], none)?.id).toBe("e1");
  });

  test("too far apart in amount is not a match", () => {
    expect(findDuplicate(row, [exp("e1", 10.4, "2026-12-01")], none)).toBeNull();
  });

  test("allows 3% on bigger amounts", () => {
    expect(
      findDuplicate({ amount: 50, paid_on: "2026-12-01" }, [exp("e1", 51.4, "2026-12-01")], none)
        ?.id,
    ).toBe("e1");
  });

  test("allows one day either side, not two", () => {
    expect(findDuplicate(row, [exp("e1", 9.99, "2026-11-30")], none)?.id).toBe("e1");
    expect(findDuplicate(row, [exp("e1", 9.99, "2026-12-02")], none)?.id).toBe("e1");
    expect(findDuplicate(row, [exp("e1", 9.99, "2026-12-03")], none)).toBeNull();
  });

  test("an expense already linked to a bank payment is not matched again", () => {
    expect(findDuplicate(row, [exp("e1", 9.99, "2026-12-01")], new Set(["e1"]))).toBeNull();
  });

  test("picks the closest amount", () => {
    const found = findDuplicate(
      row,
      [exp("far", 10.1, "2026-12-01"), exp("near", 10, "2026-12-01")],
      none,
    );
    expect(found?.id).toBe("near");
  });
});

describe("expenseDescription", () => {
  test("keeps the original amount for other currencies", () => {
    expect(
      expenseDescription({
        counterparty: "Wolt",
        original_amount: 243.22,
        original_currency: "CZK",
      }),
    ).toBe("Wolt (243.22 Kč)");
  });

  test("euro payments are just the shop name", () => {
    expect(
      expenseDescription({
        counterparty: "Spotify",
        original_amount: 12,
        original_currency: "EUR",
      }),
    ).toBe("Spotify");
  });
});

describe("syncedAgo", () => {
  const now = Date.parse("2026-12-02T20:00:00Z");
  test("reads naturally at every scale", () => {
    expect(syncedAgo(null, now)).toBe("never synced");
    expect(syncedAgo("2026-12-02T19:59:30Z", now)).toBe("synced just now");
    expect(syncedAgo("2026-12-02T19:55:00Z", now)).toBe("synced 5 min ago");
    expect(syncedAgo("2026-12-02T18:00:00Z", now)).toBe("synced 2h ago");
    expect(syncedAgo("2026-11-29T20:00:00Z", now)).toBe("synced 3 days ago");
    expect(syncedAgo("2026-12-01T19:00:00Z", now)).toBe("synced 1 day ago");
  });
});
