import { useEffect, useMemo, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import {
  fetchExpenses,
  fetchIncomes,
  formatCurrency,
  localIsoDate,
  type Income,
} from "@/lib/expenses";
import { buildPeriods, periodVerdict, shortDate, type Period } from "@/lib/periods";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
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
import { IncomeDialog } from "@/components/money/IncomeDialog";

export const Route = createFileRoute("/money")({
  component: MoneyPage,
  ssr: false,
  head: () => ({
    meta: [
      { title: "Money — Spend" },
      { name: "description", content: "Money received and how long it lasted." },
      { name: "robots", content: "noindex" },
    ],
  }),
});

const STATUS_LABEL: Record<Period["status"], string> = {
  active: "Active",
  upcoming: "Upcoming",
  ended: "Ended",
};

function MoneyPage() {
  const { user, loading } = useAuth();
  const navigate = useNavigate();
  const qc = useQueryClient();
  useEffect(() => {
    if (!loading && !user) navigate({ to: "/auth", replace: true });
  }, [loading, user, navigate]);

  const {
    data: incomes = [],
    isLoading: incomesLoading,
    error: incomesError,
  } = useQuery({
    queryKey: ["incomes", user?.id],
    queryFn: fetchIncomes,
    enabled: !!user,
  });
  const { data: expenses = [], isLoading: expensesLoading } = useQuery({
    queryKey: ["expenses", user?.id],
    queryFn: fetchExpenses,
    enabled: !!user,
  });

  const periods = useMemo(
    () => buildPeriods(incomes, expenses, localIsoDate()),
    [incomes, expenses],
  );

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<Income | null>(null);
  const [deleting, setDeleting] = useState<Income | null>(null);

  function openAdd() {
    setEditing(null);
    setDialogOpen(true);
  }
  function openEdit(income: Income) {
    setEditing(income);
    setDialogOpen(true);
  }

  const remove = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.from("incomes").delete().eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("Money removed");
      qc.invalidateQueries({ queryKey: ["incomes"] });
      setDeleting(null);
    },
    onError: (e: Error) => toast.error(e.message),
  });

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
                Money
              </h1>
              <p className="text-xs text-muted-foreground sm:text-sm">
                What came in and how long it lasted
              </p>
            </div>
          </div>
          <Button size="sm" onClick={openAdd}>
            <Plus className="mr-1.5 h-4 w-4" /> Add money
          </Button>
        </header>

        <section className="mt-6 space-y-3">
          {incomesLoading || expensesLoading ? (
            <p className="text-sm text-muted-foreground">Loading...</p>
          ) : incomesError ? (
            <p className="text-sm text-destructive">
              Couldn't load your money: {incomesError.message}
            </p>
          ) : periods.length === 0 ? (
            <Card>
              <CardContent className="flex flex-col items-center gap-3 py-10 text-center">
                <p className="text-sm text-muted-foreground">No money logged yet.</p>
                <Button size="sm" onClick={openAdd}>
                  <Plus className="mr-1.5 h-4 w-4" /> Add money
                </Button>
              </CardContent>
            </Card>
          ) : (
            periods.map((p) => (
              <PeriodRow
                key={p.income.id}
                period={p}
                onEdit={() => openEdit(p.income as Income)}
                onDelete={() => setDeleting(p.income as Income)}
              />
            ))
          )}
        </section>
      </div>

      <IncomeDialog open={dialogOpen} onOpenChange={setDialogOpen} income={editing} />

      <AlertDialog open={!!deleting} onOpenChange={(o) => !o && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove this money?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleting &&
                `${formatCurrency(Number(deleting.amount))} received ${shortDate(deleting.received_date)}. Your expenses stay as they are.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                if (deleting) remove.mutate(deleting.id);
              }}
              disabled={remove.isPending}
            >
              {remove.isPending ? "Removing..." : "Remove"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function PeriodRow({
  period: p,
  onEdit,
  onDelete,
}: {
  period: Period;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const verdict = periodVerdict(p);
  return (
    <Card>
      <CardContent className="space-y-2 pt-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-lg font-semibold tabular-nums">
                {formatCurrency(Number(p.income.amount))}
              </span>
              <Badge variant={p.status === "active" ? "default" : "secondary"}>
                {STATUS_LABEL[p.status]}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              {shortDate(p.start)} → {shortDate(p.expectedEnd)} · {p.daysTotal} days expected
            </p>
          </div>
          <div className="flex shrink-0 gap-1">
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8"
              aria-label="Edit"
              onClick={onEdit}
            >
              <Pencil className="h-4 w-4" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8"
              aria-label="Delete"
              onClick={onDelete}
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          </div>
        </div>

        {p.status !== "upcoming" && (
          <p className="text-sm tabular-nums">
            {formatCurrency(p.spent)} spent ·{" "}
            <span className={cn(p.left < 0 && "text-destructive")}>
              {p.left < 0 ? `${formatCurrency(-p.left)} over` : `${formatCurrency(p.left)} left`}
            </span>{" "}
            · {formatCurrency(p.avgDaily)}/day
          </p>
        )}
        {verdict && <p className="text-sm font-medium">{verdict}</p>}
      </CardContent>
    </Card>
  );
}
