import { describe, expect, test } from "bun:test";

import {
  classify,
  syncDateFrom,
  toInboxRow,
  type EbTransaction,
} from "../supabase/functions/_shared/bank-rules";

/** A trimmed Enable Banking transaction, shaped like the Revolut spike data. */
function tx(over: Partial<EbTransaction> & { code?: string } = {}): EbTransaction {
  const { code = "CARD_PAYMENT", ...rest } = over;
  return {
    entry_reference: "0579122a-ab0c-e30c-0ac0-08c916bb8f10",
    status: "BOOK",
    booking_date: "2026-12-01",
    credit_debit_indicator: "DBIT",
    transaction_amount: { amount: "243.22", currency: "CZK" },
    creditor: { name: "Wolt" },
    debtor: { name: "Account Holder" },
    remittance_information: ["Wolt"],
    bank_transaction_code: { code },
    ...rest,
  };
}

const topUp = (amount: string, currency: string, info: string) =>
  tx({
    code: "TOPUP",
    credit_debit_indicator: "CRDT",
    transaction_amount: { amount, currency },
    creditor: null,
    debtor: null,
    remittance_information: [info],
  });

describe("classify", () => {
  test("card payments and transfers out are expenses", () => {
    expect(classify(tx())).toBe("expense");
    expect(classify(tx({ code: "TRANSFER", creditor: { name: "a friend" } }))).toBe("expense");
  });

  test("euro Apple Pay top-ups are money", () => {
    expect(classify(topUp("1278.42", "EUR", "Apple Pay Top-Up by *8804"))).toBe("money");
  });

  test("other top-ups, exchanges and refunds are skipped", () => {
    expect(classify(topUp("950.00", "CZK", "From investment account"))).toBeNull();
    expect(classify(tx({ code: "EXCHANGE" }))).toBeNull();
    expect(classify(tx({ code: "EXCHANGE", credit_debit_indicator: "CRDT" }))).toBeNull();
    expect(classify(tx({ code: "CARD_REFUND", credit_debit_indicator: "CRDT" }))).toBeNull();
  });

  test("unknown codes: out is shown, in is skipped", () => {
    expect(classify(tx({ code: "FOO" }))).toBe("expense");
    expect(classify(tx({ code: "FOO", credit_debit_indicator: "CRDT" }))).toBeNull();
  });
});

describe("toInboxRow", () => {
  test("converts a CZK card payment to euros", () => {
    const row = toInboxRow(tx(), 0.041056);
    expect(row).toMatchObject({
      external_id: "0579122a-ab0c-e30c-0ac0-08c916bb8f10",
      paid_on: "2026-12-01",
      direction: "out",
      amount: 9.99,
      original_amount: 243.22,
      original_currency: "CZK",
      rate: 0.041056,
      counterparty: "Wolt",
      kind: "CARD_PAYMENT",
      bank_status: "BOOK",
    });
    expect(row?.raw).toBeDefined();
  });

  test("a transfer's counterparty is the person paid", () => {
    const row = toInboxRow(
      tx({
        code: "TRANSFER",
        creditor: { name: "a friend" },
        transaction_amount: { amount: "200.00", currency: "CZK" },
      }),
      0.041056,
    );
    expect(row?.counterparty).toBe("a friend");
    expect(row?.amount).toBe(8.21);
  });

  test("a euro top-up becomes incoming money", () => {
    const row = toInboxRow(topUp("1278.42", "EUR", "Apple Pay Top-Up by *8804"), 1);
    expect(row).toMatchObject({
      direction: "in",
      amount: 1278.42,
      original_amount: 1278.42,
      original_currency: "EUR",
      rate: 1,
      counterparty: "Top-up (Apple Pay *8804)",
      kind: "TOPUP",
    });
  });

  test("skipped kinds give no row", () => {
    expect(toInboxRow(tx({ code: "EXCHANGE" }), 0.04)).toBeNull();
  });

  test("toInboxRow returns null without a rate", () => {
    expect(toInboxRow(tx(), null)).toBeNull();
  });

  test("pending payments are skipped unless importPending", () => {
    const pending = tx({ status: "PDNG" });
    expect(toInboxRow(pending, 0.041056)).toBeNull();
    expect(toInboxRow(pending, 0.041056, { importPending: true })?.bank_status).toBe("PDNG");
  });

  test("counterparty falls back to the remittance text, then Unknown", () => {
    expect(
      toInboxRow(tx({ creditor: null, remittance_information: ["Billa 168"] }), 1)?.counterparty,
    ).toBe("Billa 168");
    expect(toInboxRow(tx({ creditor: null, remittance_information: [] }), 1)?.counterparty).toBe(
      "Unknown",
    );
  });
});

describe("syncDateFrom", () => {
  test("starts at sync_from when nothing is stored yet", () => {
    expect(syncDateFrom("2026-12-02", null)).toBe("2026-12-02");
  });

  test("overlaps three days with the latest stored payment", () => {
    expect(syncDateFrom("2026-12-02", "2026-12-10")).toBe("2026-12-07");
  });

  test("never goes before sync_from", () => {
    expect(syncDateFrom("2026-12-02", "2026-12-03")).toBe("2026-12-02");
  });
});
