/**
 * Which Revolut transactions (via Enable Banking) become inbox rows, and how.
 * Pure: no Deno, Supabase or network imports, so `bun test` covers it and the
 * bank-sync Edge Function imports it unchanged.
 */

/** The fields of an Enable Banking transaction that Revolut actually fills (spike, Dec 2). */
export interface EbTransaction {
  entry_reference: string;
  status: "BOOK" | "PDNG";
  booking_date: string;
  credit_debit_indicator: "DBIT" | "CRDT";
  transaction_amount: { amount: string; currency: string };
  creditor?: { name?: string | null } | null;
  debtor?: { name?: string | null } | null;
  remittance_information?: string[] | null;
  bank_transaction_code?: { code?: string | null } | null;
}

export interface InboxInsert {
  external_id: string;
  paid_on: string;
  /** In €, always positive. */
  amount: number;
  original_amount: number;
  original_currency: string;
  /** original → EUR; 1 for EUR */
  rate: number;
  direction: "out" | "in";
  counterparty: string;
  kind: string;
  bank_status: "BOOK" | "PDNG";
  raw: EbTransaction;
}

/**
 * Whether pending (not yet booked) payments are imported. Settled by the
 * pending → booked ID check on Dec 3 (plan Task 6).
 */
export const IMPORT_PENDING = false;

const SKIPPED_CODES = new Set(["EXCHANGE", "CARD_REFUND"]);
const APPLE_PAY_TOPUP = /^Apple Pay Top-Up/i;

export function classify(t: EbTransaction): "expense" | "money" | null {
  const code = t.bank_transaction_code?.code ?? "";
  const out = t.credit_debit_indicator === "DBIT";
  if (SKIPPED_CODES.has(code)) return null;
  if (out) return "expense";
  if (code === "TOPUP" && t.transaction_amount.currency === "EUR") {
    const info = t.remittance_information?.[0] ?? "";
    return APPLE_PAY_TOPUP.test(info) ? "money" : null;
  }
  return null;
}

function counterpartyOf(t: EbTransaction, out: boolean): string {
  const info = t.remittance_information?.[0]?.trim();
  if (t.bank_transaction_code?.code === "TOPUP") {
    const card = info?.match(/\*(\d{4})/)?.[1];
    return card ? `Top-up (Apple Pay *${card})` : "Top-up";
  }
  const name = (out ? t.creditor?.name : t.debtor?.name)?.trim();
  return name || info || "Unknown";
}

const toCents = (n: number) => Math.round(n * 100);

export function toInboxRow(
  t: EbTransaction,
  rate: number | null,
  opts: { importPending?: boolean } = {},
): InboxInsert | null {
  if (t.status === "PDNG" && !opts.importPending) return null;
  const role = classify(t);
  if (!role) return null;
  if (rate === null || !(rate > 0)) return null; // wait for a rate rather than store a wrong €

  const original = Math.abs(Number(t.transaction_amount.amount));
  const out = t.credit_debit_indicator === "DBIT";
  return {
    external_id: t.entry_reference,
    paid_on: t.booking_date,
    amount: toCents(original * rate) / 100,
    original_amount: original,
    original_currency: t.transaction_amount.currency,
    rate,
    direction: out ? "out" : "in",
    counterparty: counterpartyOf(t, out),
    kind: t.bank_transaction_code?.code ?? "UNKNOWN",
    bank_status: t.status,
    raw: t,
  };
}

function addDays(iso: string, n: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + n * 86_400_000).toISOString().slice(0, 10);
}

/** First day to ask the bank for: 3 days of overlap, never before the connect day. */
export function syncDateFrom(syncFrom: string, latestPaidOn: string | null): string {
  if (!latestPaidOn) return syncFrom;
  const overlap = addDays(latestPaidOn, -3);
  return overlap > syncFrom ? overlap : syncFrom;
}
