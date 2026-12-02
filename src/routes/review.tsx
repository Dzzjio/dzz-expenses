import { useEffect, useMemo, useRef, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeft, Check, Loader2, RefreshCw, Wallet, X } from "lucide-react";
import { toast } from "sonner";

import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import {
  currencyLabel,
  expenseDescription,
  findDuplicate,
  guessCategory,
  merchantKey,
  syncedAgo,
} from "@/lib/bank";
import {
  fetchBankConnection,
  fetchLinkedExpenseIds,
  fetchMerchantMemory,
  fetchPendingBankTxs,
  invokeBankSync,
  type BankTx,
} from "@/lib/bank-data";
import { fetchCategories, fetchExpenses, formatCurrency, type Income } from "@/lib/expenses";
import { shortDate } from "@/lib/periods";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { CategorySelect } from "@/components/bank/CategorySelect";
import { IncomeDialog } from "@/components/money/IncomeDialog";

export const Route = createFileRoute("/review")({
  component: ReviewPage,
  ssr: false,
  head: () => ({
    meta: [
      { title: "Review — Spend" },
      { name: "description", content: "Revolut payments waiting for review." },
      { name: "robots", content: "noindex" },
    ],
  }),
});

/**
 * Where Revolut sends the user back to. Enable Banking only accepts https return
 * URLs for live banks, so plain-http local dev falls back to the live site; from
 * there, swap the host back to localhost and keep the ?code=… to finish.
 */
const LIVE_RETURN_URL = "https://dzz-expenses.vercel.app/review";
const returnUrl = () =>
  window.location.protocol === "https:" ? `${window.location.origin}/review` : LIVE_RETURN_URL;

type AcceptItem = { tx_id: string; category_id: string; merchant_key: string; description: string };

function ReviewPage() {
  const { user, loading } = useAuth();
  const navigate = useNavigate();
  const qc = useQueryClient();
  useEffect(() => {
    if (!loading && !user) navigate({ to: "/auth", replace: true });
  }, [loading, user, navigate]);

  const enabled = !!user;
  const uid = user?.id;
  const connectionQ = useQuery({
    queryKey: ["bank-connection", uid],
    queryFn: fetchBankConnection,
    enabled,
  });
  const txsQ = useQuery({ queryKey: ["bank-txs", uid], queryFn: fetchPendingBankTxs, enabled });
  const { data: linked = new Set<string>() } = useQuery({
    queryKey: ["bank-linked", uid],
    queryFn: fetchLinkedExpenseIds,
    enabled,
  });
  const { data: memory = new Map<string, string>() } = useQuery({
    queryKey: ["merchant-memory", uid],
    queryFn: fetchMerchantMemory,
    enabled,
  });
  const { data: categories = [] } = useQuery({
    queryKey: ["categories", uid],
    queryFn: fetchCategories,
    enabled,
  });
  const { data: expenses = [] } = useQuery({
    queryKey: ["expenses", uid],
    queryFn: fetchExpenses,
    enabled,
  });

  const connection = connectionQ.data ?? null;
  const txs = useMemo(() => txsQ.data ?? [], [txsQ.data]);
  const categoryIds = useMemo(() => new Set(categories.map((c) => c.id)), [categories]);

  // Per-row picks the user made; otherwise the remembered category for that shop.
  const [picked, setPicked] = useState<Record<string, string>>({});
  // Rows flagged "Already logged?" that the user chose to add anyway.
  const [addAnyway, setAddAnyway] = useState<Set<string>>(new Set());
  const [moneyFor, setMoneyFor] = useState<BankTx | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);

  const rows = useMemo(
    () =>
      txs.map((tx) => {
        const amount = Number(tx.amount);
        const category =
          picked[tx.id] ??
          (tx.direction === "out" ? guessCategory(tx.counterparty, memory, categoryIds) : null);
        const duplicate =
          tx.direction === "out" && !addAnyway.has(tx.id)
            ? findDuplicate({ amount, paid_on: tx.paid_on }, expenses, linked)
            : null;
        return { tx, amount, category, duplicate };
      }),
    [txs, picked, memory, categoryIds, addAnyway, expenses, linked],
  );

  const refreshBank = () => {
    for (const key of ["bank-connection", "bank-txs", "bank-linked", "merchant-memory"]) {
      qc.invalidateQueries({ queryKey: [key] });
    }
  };

  // ----- Revolut connection -----

  const connect = useMutation({
    mutationFn: () =>
      invokeBankSync<{ url: string }>({
        action: "connect",
        redirect_url: returnUrl(),
      }),
    onSuccess: ({ url }) => {
      window.location.href = url;
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const finish = useMutation({
    mutationFn: (code: string) => invokeBankSync<{ inserted: number }>({ action: "finish", code }),
    onSuccess: ({ inserted }) => {
      toast.success(
        `Revolut connected · ${inserted} new ${inserted === 1 ? "payment" : "payments"}`,
      );
      refreshBank();
    },
    onError: (e: Error) => {
      toast.error(`Couldn't connect Revolut: ${e.message}`);
      refreshBank();
    },
  });

  // Back from Revolut: /review?code=…  (or ?error=… if the user declined).
  const handledReturn = useRef(false);
  useEffect(() => {
    if (!user || handledReturn.current) return;
    const params = new URLSearchParams(window.location.search);
    const code = params.get("code");
    const err = params.get("error");
    if (!code && !err) return;
    handledReturn.current = true;
    window.history.replaceState(null, "", "/review");
    if (code) finish.mutate(code);
    else toast.error(`Revolut wasn't connected: ${params.get("error_description") ?? err}`);
  }, [user, finish]);

  const sync = useMutation({
    mutationFn: () => invokeBankSync<{ inserted: number }>({ action: "sync" }),
    onSuccess: ({ inserted }) => {
      toast.success(`Synced · ${inserted} new`);
      refreshBank();
    },
    onError: (e: Error) => {
      toast.error(e.message);
      refreshBank();
    },
  });

  const disconnect = useMutation({
    mutationFn: () => invokeBankSync({ action: "disconnect" }),
    onSuccess: () => {
      toast.success("Revolut disconnected");
      setConfirmDisconnect(false);
      refreshBank();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  // ----- reviewing rows -----

  const afterReview = () => {
    refreshBank();
    qc.invalidateQueries({ queryKey: ["expenses"] });
  };

  const accept = useMutation({
    mutationFn: async (items: AcceptItem[]) => {
      const { data, error } = await supabase.rpc("accept_bank_transactions", { p_items: items });
      if (error) throw error;
      return data as number;
    },
    onSuccess: (n) => {
      toast.success(n === 1 ? "Added 1 expense" : `Added ${n} expenses`);
      afterReview();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const setStatus = useMutation({
    mutationFn: async (vars: {
      tx: BankTx;
      patch: { status: string; expense_id?: string | null; income_id?: string | null };
      undoable?: boolean;
    }) => {
      const { error } = await supabase
        .from("bank_transactions")
        .update(vars.patch)
        .eq("id", vars.tx.id);
      if (error) throw error;
      return vars;
    },
    onSuccess: ({ tx, undoable }) => {
      afterReview();
      if (undoable) {
        toast.success("Ignored", {
          description: `${tx.counterparty} · ${formatCurrency(Number(tx.amount))}`,
          duration: 8000,
          action: {
            label: "Undo",
            onClick: () => setStatus.mutate({ tx, patch: { status: "pending", expense_id: null } }),
          },
        });
      }
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const itemFor = (tx: BankTx, category: string): AcceptItem => ({
    tx_id: tx.id,
    category_id: category,
    merchant_key: merchantKey(tx.counterparty),
    description: expenseDescription({
      counterparty: tx.counterparty,
      original_amount: Number(tx.original_amount),
      original_currency: tx.original_currency,
    }),
  });

  const acceptable = rows.filter((r) => r.tx.direction === "out" && r.category && !r.duplicate);
  const busy = accept.isPending || setStatus.isPending;

  if (loading || !user) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <p className="text-sm text-muted-foreground">Loading...</p>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background">
      <div className="mx-auto max-w-3xl px-4 py-6 sm:px-6 sm:py-10">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <Button asChild variant="ghost" size="sm">
              <Link to="/">
                <ArrowLeft className="mr-1.5 h-4 w-4" /> Back
              </Link>
            </Button>
            <div>
              <h1 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
                Review
              </h1>
              <p className="text-xs text-muted-foreground sm:text-sm">
                {connection
                  ? `Revolut · ${connection.status === "error" ? "last sync failed" : syncedAgo(connection.last_synced_at)}`
                  : "Revolut payments waiting for you"}
              </p>
            </div>
          </div>
          {connection && connection.status !== "expired" && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => sync.mutate()}
              disabled={sync.isPending}
            >
              {sync.isPending ? (
                <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
              ) : (
                <RefreshCw className="mr-1.5 h-4 w-4" />
              )}
              Sync now
            </Button>
          )}
        </header>

        <section className="mt-6 space-y-3">
          {connectionQ.isLoading || txsQ.isLoading || finish.isPending ? (
            <p className="text-sm text-muted-foreground">
              {finish.isPending ? "Connecting Revolut..." : "Loading..."}
            </p>
          ) : connectionQ.error || txsQ.error ? (
            <p className="text-sm text-destructive">
              Couldn't load the inbox: {(connectionQ.error ?? txsQ.error)?.message}
            </p>
          ) : (
            <>
              {!connection && (
                <Card>
                  <CardContent className="flex flex-col items-center gap-3 py-10 text-center">
                    <p className="text-sm text-muted-foreground">
                      Connect Revolut to pull your payments in automatically. Read-only.
                    </p>
                    <Button size="sm" onClick={() => connect.mutate()} disabled={connect.isPending}>
                      {connect.isPending ? "Opening Revolut..." : "Connect Revolut"}
                    </Button>
                  </CardContent>
                </Card>
              )}

              {connection?.status === "expired" && (
                <Card className="border-destructive/50">
                  <CardContent className="flex flex-wrap items-center justify-between gap-3 py-4">
                    <p className="flex items-center gap-2 text-sm text-destructive">
                      <AlertTriangle className="h-4 w-4" /> Your Revolut access expired. Reconnect
                      to keep syncing.
                    </p>
                    <Button size="sm" onClick={() => connect.mutate()} disabled={connect.isPending}>
                      Reconnect Revolut
                    </Button>
                  </CardContent>
                </Card>
              )}

              {connection?.status === "error" && (
                <Card className="border-destructive/50">
                  <CardContent className="space-y-1 py-4 text-sm">
                    <p className="flex items-center gap-2 font-medium text-destructive">
                      <AlertTriangle className="h-4 w-4" /> The last sync failed
                    </p>
                    {connection.last_error && (
                      <p className="break-words text-xs text-muted-foreground">
                        {connection.last_error}
                      </p>
                    )}
                    <p className="text-xs text-muted-foreground">
                      Last good sync: {syncedAgo(connection.last_synced_at).replace(/^synced /, "")}
                    </p>
                  </CardContent>
                </Card>
              )}

              {connection && rows.length === 0 && (
                <Card>
                  <CardContent className="py-10 text-center text-sm text-muted-foreground">
                    Nothing to review. New payments show up here after each sync.
                  </CardContent>
                </Card>
              )}

              {rows.length > 0 && (
                <Card>
                  <CardContent className="divide-y p-0">
                    {rows.map(({ tx, amount, category, duplicate }) => (
                      <div key={tx.id} className="space-y-2 px-4 py-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium">{tx.counterparty}</p>
                            <p className="text-xs tabular-nums text-muted-foreground">
                              {shortDate(tx.paid_on)} ·{" "}
                              {tx.original_currency === "EUR"
                                ? `${tx.direction === "in" ? "+" : ""}${formatCurrency(amount)}`
                                : `${Number(tx.original_amount).toFixed(2)} ${currencyLabel(tx.original_currency)} → ${formatCurrency(amount)}`}
                              {tx.bank_status === "PDNG" && " · pending"}
                            </p>
                          </div>

                          {tx.direction === "out" ? (
                            <>
                              <CategorySelect
                                categories={categories}
                                value={category}
                                onChange={(id) => setPicked((p) => ({ ...p, [tx.id]: id }))}
                                className="h-8 w-40"
                              />
                              {!duplicate && (
                                <Button
                                  size="icon"
                                  className="h-8 w-8"
                                  aria-label="Add as expense"
                                  disabled={!category || busy}
                                  onClick={() => category && accept.mutate([itemFor(tx, category)])}
                                >
                                  <Check className="h-4 w-4" />
                                </Button>
                              )}
                            </>
                          ) : (
                            <Button size="sm" variant="outline" onClick={() => setMoneyFor(tx)}>
                              <Wallet className="mr-1.5 h-4 w-4" /> Add as money…
                            </Button>
                          )}
                          <Button
                            size="icon"
                            variant="ghost"
                            className="h-8 w-8"
                            aria-label="Ignore"
                            disabled={busy}
                            onClick={() =>
                              setStatus.mutate({ tx, patch: { status: "ignored" }, undoable: true })
                            }
                          >
                            <X className="h-4 w-4" />
                          </Button>
                        </div>

                        {duplicate && (
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <span className="flex items-center gap-1.5 text-amber-600 dark:text-amber-400">
                              <AlertTriangle className="h-3.5 w-3.5" /> Already logged?{" "}
                              {formatCurrency(Number(duplicate.amount))}
                              {duplicate.category ? ` ${duplicate.category.name}` : ""},{" "}
                              {shortDate(duplicate.expense_date)}
                            </span>
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7"
                              disabled={busy}
                              onClick={() =>
                                setStatus.mutate({
                                  tx,
                                  patch: { status: "ignored", expense_id: duplicate.id },
                                })
                              }
                            >
                              Same one
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-7"
                              onClick={() => setAddAnyway((s) => new Set(s).add(tx.id))}
                            >
                              Add anyway
                            </Button>
                          </div>
                        )}
                      </div>
                    ))}
                  </CardContent>
                </Card>
              )}

              {acceptable.length > 0 && (
                <div className="flex justify-end">
                  <Button
                    onClick={() => accept.mutate(acceptable.map((r) => itemFor(r.tx, r.category!)))}
                    disabled={busy}
                  >
                    <Check className="mr-1.5 h-4 w-4" /> Accept all {acceptable.length}
                  </Button>
                </div>
              )}

              {connection && (
                <div className="pt-6 text-center">
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-muted-foreground"
                    onClick={() => setConfirmDisconnect(true)}
                  >
                    Disconnect Revolut
                  </Button>
                </div>
              )}
            </>
          )}
        </section>
      </div>

      <IncomeDialog
        open={!!moneyFor}
        onOpenChange={(o) => !o && setMoneyFor(null)}
        income={null}
        prefill={
          moneyFor
            ? { amount: Number(moneyFor.amount), received_date: moneyFor.paid_on }
            : undefined
        }
        onSaved={(income: Income) => {
          if (moneyFor) {
            setStatus.mutate({ tx: moneyFor, patch: { status: "accepted", income_id: income.id } });
          }
          qc.invalidateQueries({ queryKey: ["incomes"] });
        }}
      />

      <AlertDialog open={confirmDisconnect} onOpenChange={setConfirmDisconnect}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect Revolut?</AlertDialogTitle>
            <AlertDialogDescription>
              Syncing stops and the app's access to Revolut is withdrawn. Payments already in the
              inbox stay.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                disconnect.mutate();
              }}
              disabled={disconnect.isPending}
            >
              {disconnect.isPending ? "Disconnecting..." : "Disconnect"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
