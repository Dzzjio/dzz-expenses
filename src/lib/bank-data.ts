import { supabase } from "@/integrations/supabase/client";
import type { Tables } from "@/integrations/supabase/types";

export type BankTx = Tables<"bank_transactions">;
/** The columns the browser is allowed to read (no session_id / accounts). */
export type BankConnection = Pick<
  Tables<"bank_connections">,
  "id" | "status" | "valid_until" | "last_synced_at" | "last_error" | "sync_from" | "created_at"
>;

const CONNECTION_COLUMNS =
  "id, status, valid_until, last_synced_at, last_error, sync_from, created_at";

/** Inbox rows still waiting for review, oldest first. */
export async function fetchPendingBankTxs(): Promise<BankTx[]> {
  const { data, error } = await supabase
    .from("bank_transactions")
    .select("*")
    .eq("status", "pending")
    .order("paid_on", { ascending: true })
    .order("created_at", { ascending: true });
  if (error) throw error;
  return data ?? [];
}

/** Expenses already tied to a bank payment, so "Already logged?" skips them. */
export async function fetchLinkedExpenseIds(): Promise<Set<string>> {
  const { data, error } = await supabase
    .from("bank_transactions")
    .select("expense_id")
    .not("expense_id", "is", null);
  if (error) throw error;
  return new Set((data ?? []).map((r) => r.expense_id as string));
}

export async function fetchBankConnection(): Promise<BankConnection | null> {
  const { data, error } = await supabase
    .from("bank_connections")
    .select(CONNECTION_COLUMNS)
    .maybeSingle();
  if (error) throw error;
  return (data as BankConnection | null) ?? null;
}

/** merchant_key → category_id */
export async function fetchMerchantMemory(): Promise<Map<string, string>> {
  const { data, error } = await supabase
    .from("merchant_categories")
    .select("merchant_key, category_id");
  if (error) throw error;
  return new Map((data ?? []).map((r) => [r.merchant_key, r.category_id]));
}

export type BankSyncBody =
  | { action: "connect"; redirect_url: string }
  | { action: "finish"; code: string }
  | { action: "sync" }
  | { action: "disconnect" };

/** Calls the bank-sync Edge Function; throws with its `error` message. */
export async function invokeBankSync<T = { ok: true; inserted?: number; url?: string }>(
  body: BankSyncBody,
): Promise<T> {
  const { data, error } = await supabase.functions.invoke("bank-sync", { body });
  if (error) {
    let message = error.message;
    const ctx = (error as { context?: Response }).context;
    if (ctx && typeof ctx.json === "function") {
      try {
        const payload = await ctx.json();
        if (payload?.error) message = payload.error;
      } catch {
        // keep the generic message
      }
    }
    throw new Error(message);
  }
  return data as T;
}
