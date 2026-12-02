import { useEffect, useMemo, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Plus,
  Download,
  Pencil,
  Trash2,
  Wallet,
  Inbox,
  TrendingUp,
  Receipt,
  BarChart3,
  Settings,
  ChevronLeft,
  ChevronRight,
  Copy,
  Search,
} from "lucide-react";
import { toast } from "sonner";

import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import {
  fetchCategories,
  fetchExpenses,
  fetchIncomes,
  fetchMainCategories,
  formatCurrency,
  localIsoDate,
  type ExpenseWithCategory,
} from "@/lib/expenses";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { CategoryBadge } from "@/components/expense/CategoryBadge";
import { DeltaBadge, type Delta } from "@/components/expense/DeltaBadge";
import { CategoryChart } from "@/components/expense/CategoryChart";
import { SpendingLineChart } from "@/components/expense/SpendingLineChart";
import { ExpenseDialog } from "@/components/expense/ExpenseDialog";
import { SettingsDialog } from "@/components/SettingsDialog";
import { AppLogo } from "@/components/AppLogo";
import { IncomeDialog } from "@/components/money/IncomeDialog";
import { MoneyPeriodCard } from "@/components/money/MoneyPeriodCard";
import { ReviewCard } from "@/components/bank/ReviewCard";
import { activePeriod, buildPeriods } from "@/lib/periods";

export const Route = createFileRoute("/")({
  component: DashboardPage,
  ssr: false,
  head: () => ({
    meta: [
      { title: "Spend — personal expense tracker" },
      {
        name: "description",
        content: "A minimal expense tracker to log, categorize, and export your spending.",
      },
      { property: "og:title", content: "Spend — personal expense tracker" },
      {
        property: "og:description",
        content: "A minimal expense tracker to log, categorize, and export your spending.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
});

type RangePreset = "month" | "year" | "all" | "custom";

function iso(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate(),
  ).padStart(2, "0")}`;
}
function startOfMonthISO(d = new Date()) {
  return iso(new Date(d.getFullYear(), d.getMonth(), 1));
}
function endOfMonthISO(d = new Date()) {
  return iso(new Date(d.getFullYear(), d.getMonth() + 1, 0));
}
function todayISO() {
  return iso(new Date());
}

function formatDate(isoStr: string) {
  const d = new Date(isoStr + "T00:00:00");
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function monthLabel(d: Date) {
  return d.toLocaleDateString(undefined, { month: "long", year: "numeric" });
}

function rangeLabel(
  preset: RangePreset,
  from: string,
  to: string,
  monthCursor: Date,
  yearCursor: number,
) {
  if (preset === "month") return monthLabel(monthCursor);
  if (preset === "year") return String(yearCursor);
  if (preset === "all") return "All time";
  if (customRangeError(from, to)) return "Custom range";
  return `${formatDate(from)} – ${formatDate(to)}`;
}

/** Why a custom From/To pair can't be used, or null when it's fine. */
function customRangeError(from: string, to: string): string | null {
  if (!from || !to) return "Pick both a start and an end date.";
  if (from > to) return "The start date must be on or before the end date.";
  return null;
}

type Period = { from: string; to: string; label: string; shortLabel: string };

/** The period immediately before the current one, same length. "All time" has none. */
function previousPeriod(
  preset: RangePreset,
  from: string,
  to: string,
  monthCursor: Date,
  yearCursor: number,
): Period | null {
  if (preset === "month") {
    const p = new Date(monthCursor.getFullYear(), monthCursor.getMonth() - 1, 1);
    return {
      from: startOfMonthISO(p),
      to: endOfMonthISO(p),
      label: monthLabel(p),
      shortLabel: p.toLocaleDateString(undefined, { month: "short", year: "numeric" }),
    };
  }
  if (preset === "year") {
    const y = yearCursor - 1;
    return { from: `${y}-01-01`, to: `${y}-12-31`, label: String(y), shortLabel: String(y) };
  }
  if (preset === "custom") {
    const start = new Date(from + "T00:00:00");
    const end = new Date(to + "T00:00:00");
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) return null;
    const days = Math.round((end.getTime() - start.getTime()) / 86_400_000) + 1;
    const pEnd = new Date(start);
    pEnd.setDate(pEnd.getDate() - 1);
    const pStart = new Date(pEnd);
    pStart.setDate(pStart.getDate() - (days - 1));
    return {
      from: iso(pStart),
      to: iso(pEnd),
      label: `${formatDate(iso(pStart))} – ${formatDate(iso(pEnd))}`,
      shortLabel: "previous period",
    };
  }
  return null;
}

function pctChange(current: number, previous: number): number | null {
  if (previous === 0) return null;
  return ((current - previous) / previous) * 100;
}

function fileLabel(preset: RangePreset, monthCursor: Date, yearCursor: number) {
  if (preset === "month")
    return `${monthCursor.getFullYear()}-${String(monthCursor.getMonth() + 1).padStart(2, "0")}`;
  if (preset === "year") return String(yearCursor);
  return todayISO();
}

function DashboardPage() {
  const qc = useQueryClient();
  const { user, loading: authLoading } = useAuth();
  const navigate = useNavigate();

  useEffect(() => {
    if (!authLoading && !user) navigate({ to: "/auth", replace: true });
  }, [authLoading, user, navigate]);

  const { data: mainCategories = [] } = useQuery({
    queryKey: ["main_categories", user?.id],
    queryFn: fetchMainCategories,
    enabled: !!user,
  });
  const { data: categories = [] } = useQuery({
    queryKey: ["categories", user?.id],
    queryFn: fetchCategories,
    enabled: !!user,
  });
  const { data: expenses = [], isLoading: expensesLoading } = useQuery({
    queryKey: ["expenses", user?.id],
    queryFn: fetchExpenses,
    enabled: !!user,
  });
  const { data: incomes = [], isSuccess: incomesLoaded } = useQuery({
    queryKey: ["incomes", user?.id],
    queryFn: fetchIncomes,
    enabled: !!user,
  });
  const isLoading = authLoading || expensesLoading;

  // Always the period running today, whatever the date filter below shows.
  const currentPeriod = useMemo(
    () => activePeriod(buildPeriods(incomes, expenses, localIsoDate())),
    [incomes, expenses],
  );
  const [incomeOpen, setIncomeOpen] = useState(false);

  const [expenseOpen, setExpenseOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [editing, setEditing] = useState<ExpenseWithCategory | null>(null);
  /** Expense whose values prefill a new one ("Duplicate"). */
  const [duplicating, setDuplicating] = useState<ExpenseWithCategory | null>(null);

  function openAdd() {
    setEditing(null);
    setDuplicating(null);
    setExpenseOpen(true);
  }
  function openEdit(e: ExpenseWithCategory) {
    setDuplicating(null);
    setEditing(e);
    setExpenseOpen(true);
  }
  function openDuplicate(e: ExpenseWithCategory) {
    setEditing(null);
    setDuplicating(e);
    setExpenseOpen(true);
  }

  // Table-only search and sort: the cards and charts keep showing the whole period.
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<SortId>("date-desc");

  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [mainFilter, setMainFilter] = useState<string>("all");

  // Changing the main category drops a sub-category pick that no longer belongs to it,
  // otherwise the Category select shows a stale value and every row gets filtered out.
  function handleMainFilterChange(next: string) {
    setMainFilter(next);
    if (categoryFilter === "all" || next === "all") return;
    const selected = categories.find((c) => c.id === categoryFilter);
    if (selected && selected.main_category_id !== next) setCategoryFilter("all");
  }
  const [rangePreset, setRangePreset] = useState<RangePreset>("month");
  const [monthCursor, setMonthCursor] = useState(() => {
    const n = new Date();
    return new Date(n.getFullYear(), n.getMonth(), 1);
  });
  const [yearCursor, setYearCursor] = useState(() => new Date().getFullYear());
  const [customFrom, setCustomFrom] = useState(startOfMonthISO());
  const [customTo, setCustomTo] = useState(todayISO());

  const { from, to } = useMemo(() => {
    if (rangePreset === "month")
      return { from: startOfMonthISO(monthCursor), to: endOfMonthISO(monthCursor) };
    if (rangePreset === "year") return { from: `${yearCursor}-01-01`, to: `${yearCursor}-12-31` };
    if (rangePreset === "custom") return { from: customFrom, to: customTo };
    return { from: "0000-01-01", to: "9999-12-31" };
  }, [rangePreset, monthCursor, yearCursor, customFrom, customTo]);

  const rangeError = rangePreset === "custom" ? customRangeError(customFrom, customTo) : null;

  function shiftRange(dir: -1 | 1) {
    if (rangePreset === "month") {
      setMonthCursor((c) => new Date(c.getFullYear(), c.getMonth() + dir, 1));
    } else if (rangePreset === "year") {
      setYearCursor((y) => y + dir);
    }
  }

  const byCategory = useMemo(
    () =>
      expenses.filter((e) => {
        if (categoryFilter !== "all" && e.category_id !== categoryFilter) return false;
        if (mainFilter !== "all" && e.category?.main_category_id !== mainFilter) return false;
        return true;
      }),
    [expenses, categoryFilter, mainFilter],
  );

  const filtered = useMemo(
    () => byCategory.filter((e) => e.expense_date >= from && e.expense_date <= to),
    [byCategory, from, to],
  );

  const previous = useMemo(
    () => previousPeriod(rangePreset, from, to, monthCursor, yearCursor),
    [rangePreset, from, to, monthCursor, yearCursor],
  );

  // Same category filters, previous period — what the deltas and the dashed line compare against.
  const prevFiltered = useMemo(
    () =>
      previous
        ? byCategory.filter((e) => e.expense_date >= previous.from && e.expense_date <= previous.to)
        : [],
    [byCategory, previous],
  );

  const stats = useMemo(() => summarize(filtered), [filtered]);
  const prevStats = useMemo(() => summarize(prevFiltered), [prevFiltered]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const matched = q ? filtered.filter((e) => matchesSearch(e, q)) : filtered;
    return sortExpenses(matched, sort);
  }, [filtered, search, sort]);
  const rowsTotal = useMemo(() => summarize(rows).total, [rows]);
  const searching = search.trim() !== "";
  const emptyMessage =
    rangeError ??
    (searching && filtered.length > 0
      ? `Nothing matches “${search.trim()}”.`
      : "No expenses match your filters.");

  const label = rangeLabel(rangePreset, from, to, monthCursor, yearCursor);

  // Clicking a slice or legend row drives the same filters as the selects (click again to clear).
  function selectMain(id: string) {
    if (mainFilter === id) {
      setMainFilter("all");
    } else {
      setMainFilter(id);
    }
    setCategoryFilter("all");
  }
  function selectCategory(id: string, mainId: string) {
    if (categoryFilter === id) {
      setCategoryFilter("all");
    } else {
      setMainFilter(mainId);
      setCategoryFilter(id);
    }
  }

  // Delete straight away; the toast offers Undo, which puts the same row back
  // (same id and created_at, so ordering and export numbering are unchanged).
  const restoreMutation = useMutation({
    mutationFn: async (e: ExpenseWithCategory) => {
      const { error } = await supabase.from("expenses").insert({
        id: e.id,
        amount: e.amount,
        description: e.description,
        category_id: e.category_id,
        expense_date: e.expense_date,
        created_at: e.created_at,
      } as never);
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("Expense restored");
      qc.invalidateQueries({ queryKey: ["expenses"] });
    },
    onError: (e: Error) => toast.error(`Couldn't restore: ${e.message}`),
  });

  const deleteMutation = useMutation({
    mutationFn: async (e: ExpenseWithCategory) => {
      const { error } = await supabase.from("expenses").delete().eq("id", e.id);
      if (error) throw error;
      return e;
    },
    onSuccess: (e) => {
      qc.invalidateQueries({ queryKey: ["expenses"] });
      toast.success("Expense deleted", {
        description: `${formatCurrency(Number(e.amount))}${e.description ? ` · ${e.description}` : ""}`,
        duration: 8000,
        action: { label: "Undo", onClick: () => restoreMutation.mutate(e) },
      });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const [exporting, setExporting] = useState(false);

  async function handleExport() {
    if (rangeError) {
      toast.error(rangeError);
      return;
    }
    if (filtered.length === 0) {
      toast.error(`No expenses in ${label}`);
      return;
    }
    if (filtered.every((e) => e.category?.exclude_from_export)) {
      toast.error(`Only personal expenses in ${label} — nothing to export`);
      return;
    }
    setExporting(true);
    try {
      // Loaded on demand: the spreadsheet library is big and most sessions never export
      const { exportExpensesToExcel } = await import("@/lib/export-excel");
      await exportExpensesToExcel(filtered, {
        periodLabel: label,
        fileLabel: fileLabel(rangePreset, monthCursor, yearCursor),
        filters: {
          mainCategory: mainCategories.find((m) => m.id === mainFilter)?.name,
          category: categories.find((c) => c.id === categoryFilter)?.name,
        },
      });
      toast.success("Export ready");
    } catch (err) {
      toast.error(`Export failed: ${(err as Error).message}`);
    } finally {
      setExporting(false);
    }
  }

  if (authLoading || !user) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <p className="text-sm text-muted-foreground">Loading...</p>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background">
      <div className="mx-auto max-w-6xl px-4 py-6 sm:px-6 sm:py-10">
        {/* Header */}
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <AppLogo />

            <div>
              <h1 className="arcade-logo font-pixel text-lg uppercase leading-none tracking-wide sm:text-2xl">
                dzz-expenses
              </h1>
              <p className="hud-label mt-2 text-neon-yellow">Personal expense tracker</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button asChild variant="outline" size="sm">
              <Link to="/money">
                <Wallet className="mr-1.5 h-4 w-4" /> Money
              </Link>
            </Button>
            <Button asChild variant="outline" size="sm">
              <Link to="/review">
                <Inbox className="mr-1.5 h-4 w-4" /> Review
              </Link>
            </Button>
            <Button asChild variant="outline" size="sm">
              <Link to="/summary">
                <BarChart3 className="mr-1.5 h-4 w-4" /> Summary
              </Link>
            </Button>
            <Button variant="outline" size="sm" onClick={handleExport} disabled={exporting}>
              <Download className="mr-1.5 h-4 w-4" /> {exporting ? "Exporting…" : "Export"}
            </Button>
            <Button size="sm" onClick={openAdd}>
              <Plus className="mr-1.5 h-4 w-4" /> Add expense
            </Button>
            <Button variant="ghost" size="icon" className="h-9 w-9" asChild>
              <a
                href="https://github.com/Dzzjio/dzz-expenses"
                target="_blank"
                rel="noopener noreferrer"
                title="GitHub"
                aria-label="GitHub repository"
              >
                <svg viewBox="0 0 24 24" className="h-4 w-4" fill="currentColor" aria-hidden="true">
                  <path d="M12 .5C5.73.5.5 5.73.5 12c0 5.08 3.29 9.39 7.86 10.91.58.1.79-.25.79-.56v-2c-3.2.7-3.87-1.37-3.87-1.37-.52-1.33-1.28-1.69-1.28-1.69-1.04-.71.08-.7.08-.7 1.15.08 1.76 1.18 1.76 1.18 1.03 1.76 2.69 1.25 3.35.96.1-.74.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.28 1.18-3.09-.12-.29-.51-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.78 0c2.2-1.49 3.17-1.18 3.17-1.18.62 1.59.23 2.76.11 3.05.74.81 1.18 1.83 1.18 3.09 0 4.42-2.69 5.39-5.25 5.68.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.73 18.27.5 12 .5Z" />
                </svg>
              </a>
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="h-9 w-9"
              title="Settings"
              aria-label="Settings"
              onClick={() => setSettingsOpen(true)}
            >
              <Settings className="h-4 w-4" />
            </Button>
          </div>
        </header>

        {incomesLoaded && (
          <section className="mt-6">
            <MoneyPeriodCard period={currentPeriod} onAdd={() => setIncomeOpen(true)} />
          </section>
        )}
        <section className="mt-3 empty:hidden">
          <ReviewCard />
        </section>

        {/* Global timeline filter */}
        <section className="mt-6">
          <Card>
            <CardContent className="pt-5">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
                <div className="space-y-1.5">
                  <Label className="text-xs">Date range</Label>
                  <Select
                    value={rangePreset}
                    onValueChange={(v) => setRangePreset(v as RangePreset)}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="month">Monthly</SelectItem>
                      <SelectItem value="year">Yearly</SelectItem>
                      <SelectItem value="all">All time</SelectItem>
                      <SelectItem value="custom">Custom</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                {(rangePreset === "month" || rangePreset === "year") && (
                  <div className="space-y-1.5">
                    <Label className="text-xs">{rangePreset === "month" ? "Month" : "Year"}</Label>
                    <div className="flex items-center gap-1">
                      <Button
                        variant="outline"
                        size="icon"
                        className="h-9 w-9 shrink-0"
                        aria-label="Previous period"
                        onClick={() => shiftRange(-1)}
                      >
                        <ChevronLeft className="h-4 w-4" />
                      </Button>
                      <div className="flex h-9 flex-1 items-center justify-center rounded-md border px-2 text-sm font-medium tabular-nums">
                        {label}
                      </div>
                      <Button
                        variant="outline"
                        size="icon"
                        className="h-9 w-9 shrink-0"
                        aria-label="Next period"
                        onClick={() => shiftRange(1)}
                      >
                        <ChevronRight className="h-4 w-4" />
                      </Button>
                    </div>
                  </div>
                )}

                {rangePreset === "custom" && (
                  <>
                    <div className="space-y-1.5">
                      <Label className="text-xs">From</Label>
                      <Input
                        type="date"
                        value={customFrom}
                        max={customTo || undefined}
                        aria-invalid={!!rangeError}
                        aria-describedby={rangeError ? "range-error" : undefined}
                        onChange={(e) => setCustomFrom(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label className="text-xs">To</Label>
                      <Input
                        type="date"
                        value={customTo}
                        min={customFrom || undefined}
                        aria-invalid={!!rangeError}
                        aria-describedby={rangeError ? "range-error" : undefined}
                        onChange={(e) => setCustomTo(e.target.value)}
                      />
                    </div>
                  </>
                )}
                <div className="space-y-1.5">
                  <Label className="text-xs">Main category</Label>
                  <Select value={mainFilter} onValueChange={handleMainFilterChange}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All main</SelectItem>
                      {mainCategories.map((m) => (
                        <SelectItem key={m.id} value={m.id}>
                          <span className="flex items-center gap-2">
                            <span
                              className="h-2 w-2 rounded-full"
                              style={{ backgroundColor: m.color }}
                            />
                            {m.name}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs">Category</Label>
                  <Select value={categoryFilter} onValueChange={setCategoryFilter}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All categories</SelectItem>
                      {categories
                        .filter((c) => mainFilter === "all" || c.main_category_id === mainFilter)
                        .map((c) => (
                          <SelectItem key={c.id} value={c.id}>
                            <span className="flex items-center gap-2">
                              <span
                                className="h-2 w-2 rounded-full"
                                style={{ backgroundColor: c.color }}
                              />
                              {c.name}
                            </span>
                          </SelectItem>
                        ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              {rangeError && (
                <p id="range-error" role="alert" className="mt-3 text-xs text-destructive">
                  {rangeError}
                </p>
              )}
            </CardContent>
          </Card>
        </section>

        {/* Summary cards (reflect current filter) */}
        <section className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
          <SummaryCard
            icon={<TrendingUp className="h-4 w-4" />}
            label="Total spent"
            value={formatCurrency(stats.total)}
            hint={label}
            delta={
              previous && {
                pct: pctChange(stats.total, prevStats.total),
                text: formatCurrency(Math.abs(stats.total - prevStats.total)),
                vs: previous.shortLabel,
              }
            }
          />
          <SummaryCard
            icon={<Receipt className="h-4 w-4" />}
            label="Expenses"
            value={String(stats.count)}
            hint={label}
            delta={
              previous && {
                pct: pctChange(stats.count, prevStats.count),
                text: String(Math.abs(stats.count - prevStats.count)),
                vs: previous.shortLabel,
                absolute: true,
              }
            }
          />
          <SummaryCard
            icon={<Wallet className="h-4 w-4" />}
            label="Average / expense"
            value={formatCurrency(stats.avg)}
            hint={label}
            delta={
              previous && {
                pct: pctChange(stats.avg, prevStats.avg),
                text: formatCurrency(Math.abs(stats.avg - prevStats.avg)),
                vs: previous.shortLabel,
              }
            }
          />
        </section>

        {/* Charts */}
        <section className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">By category · {label}</CardTitle>
            </CardHeader>
            <CardContent>
              <CategoryChart
                expenses={filtered}
                activeMain={mainFilter}
                activeCategory={categoryFilter}
                onSelectMain={selectMain}
                onSelectCategory={selectCategory}
              />
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Spending over time · {label}</CardTitle>
            </CardHeader>
            <CardContent>
              <SpendingLineChart
                expenses={filtered}
                from={from}
                to={to}
                label={label}
                compare={previous && { ...previous, expenses: prevFiltered }}
              />
            </CardContent>
          </Card>
        </section>

        {/* Table */}
        <section className="mt-4">
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Expenses · {label}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search description, category or amount"
                    aria-label="Search expenses"
                    className="pl-8"
                  />
                </div>
                <Select value={sort} onValueChange={(v) => setSort(v as SortId)}>
                  <SelectTrigger className="sm:w-48" aria-label="Sort expenses">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SORTS.map((s) => (
                      <SelectItem key={s.id} value={s.id}>
                        {s.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="flex items-center justify-between text-sm">
                <span className="text-muted-foreground">
                  {searching
                    ? `${rows.length} of ${filtered.length} ${filtered.length === 1 ? "expense" : "expenses"}`
                    : `${filtered.length} ${filtered.length === 1 ? "expense" : "expenses"}`}
                </span>
                <span className="font-medium tabular-nums text-foreground">
                  {formatCurrency(rowsTotal)}
                </span>
              </div>

              {/* Desktop table */}
              <div className="hidden overflow-hidden rounded-lg border sm:block">
                <table className="w-full text-sm">
                  <thead className="bg-muted/50 text-xs uppercase text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 text-left font-medium">Date</th>
                      <th className="px-3 py-2 text-left font-medium">Description</th>
                      <th className="px-3 py-2 text-left font-medium">Category</th>
                      <th className="px-3 py-2 text-right font-medium">Amount</th>
                      <th className="px-3 py-2">
                        <span className="sr-only">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {isLoading && (
                      <tr>
                        <td colSpan={5} className="px-3 py-10 text-center text-muted-foreground">
                          Loading...
                        </td>
                      </tr>
                    )}
                    {!isLoading && rows.length === 0 && (
                      <tr>
                        <td colSpan={5} className="px-3 py-10 text-center text-muted-foreground">
                          {emptyMessage}
                        </td>
                      </tr>
                    )}
                    {rows.map((e) => (
                      <tr key={e.id} className="border-t hover:bg-muted/30">
                        <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">
                          {formatDate(e.expense_date)}
                        </td>
                        <td className="px-3 py-2 text-foreground">
                          {e.description || <span className="text-muted-foreground">—</span>}
                        </td>
                        <td className="px-3 py-2">
                          {e.category && <CategoryBadge category={e.category} />}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-right font-medium tabular-nums">
                          {formatCurrency(Number(e.amount))}
                        </td>
                        <td className="px-3 py-2 text-right">
                          <RowActions
                            expense={e}
                            size="h-8 w-8"
                            deleting={
                              deleteMutation.isPending && deleteMutation.variables?.id === e.id
                            }
                            onEdit={openEdit}
                            onDuplicate={openDuplicate}
                            onDelete={(x) => deleteMutation.mutate(x)}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Mobile list */}
              <div className="space-y-2 sm:hidden">
                {isLoading && (
                  <p className="py-6 text-center text-sm text-muted-foreground">Loading...</p>
                )}
                {!isLoading && rows.length === 0 && (
                  <p className="py-6 text-center text-sm text-muted-foreground">{emptyMessage}</p>
                )}
                {rows.map((e) => (
                  <div key={e.id} className="rounded-lg border p-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          {e.category && <CategoryBadge category={e.category} />}
                          <span className="text-xs text-muted-foreground">
                            {formatDate(e.expense_date)}
                          </span>
                        </div>
                        {e.description && (
                          <p className="mt-1.5 truncate text-sm text-foreground">{e.description}</p>
                        )}
                      </div>
                      <div className="text-right">
                        <div className="font-semibold tabular-nums">
                          {formatCurrency(Number(e.amount))}
                        </div>
                        <div className="mt-1">
                          <RowActions
                            expense={e}
                            size="h-7 w-7"
                            deleting={
                              deleteMutation.isPending && deleteMutation.variables?.id === e.id
                            }
                            onEdit={openEdit}
                            onDuplicate={openDuplicate}
                            onDelete={(x) => deleteMutation.mutate(x)}
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        </section>
      </div>

      <ExpenseDialog
        open={expenseOpen}
        onOpenChange={setExpenseOpen}
        categories={categories}
        expense={editing}
        template={duplicating}
        expenses={expenses}
      />
      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
      <IncomeDialog open={incomeOpen} onOpenChange={setIncomeOpen} income={null} />
    </div>
  );
}

type SortId = "date-desc" | "date-asc" | "amount-desc" | "amount-asc" | "category";

const SORTS: { id: SortId; label: string }[] = [
  { id: "date-desc", label: "Newest first" },
  { id: "date-asc", label: "Oldest first" },
  { id: "amount-desc", label: "Amount: high to low" },
  { id: "amount-asc", label: "Amount: low to high" },
  { id: "category", label: "Category A–Z" },
];

/** Case-insensitive match on description, category, main category or amount ("12", "12.5", "€12"). */
function matchesSearch(e: ExpenseWithCategory, q: string) {
  const amountQuery = q.replace(/[€\s]/g, "").replace(",", ".");
  return (
    (e.description ?? "").toLowerCase().includes(q) ||
    (e.category?.name ?? "").toLowerCase().includes(q) ||
    (e.category?.main_category?.name ?? "").toLowerCase().includes(q) ||
    (amountQuery !== "" && Number(e.amount).toFixed(2).includes(amountQuery))
  );
}

/** Newest first: same order the server returns (date, then time added). */
function byDateDesc(a: ExpenseWithCategory, b: ExpenseWithCategory) {
  return b.expense_date.localeCompare(a.expense_date) || b.created_at.localeCompare(a.created_at);
}

function sortExpenses(list: ExpenseWithCategory[], sort: SortId) {
  const out = [...list];
  switch (sort) {
    case "date-desc":
      return out.sort(byDateDesc);
    case "date-asc":
      return out.sort((a, b) => byDateDesc(b, a));
    case "amount-desc":
      return out.sort((a, b) => Number(b.amount) - Number(a.amount) || byDateDesc(a, b));
    case "amount-asc":
      return out.sort((a, b) => Number(a.amount) - Number(b.amount) || byDateDesc(a, b));
    case "category":
      return out.sort(
        (a, b) =>
          (a.category?.name ?? "").localeCompare(b.category?.name ?? "") || byDateDesc(a, b),
      );
  }
}

function RowActions({
  expense,
  size,
  deleting,
  onEdit,
  onDuplicate,
  onDelete,
}: {
  expense: ExpenseWithCategory;
  size: string;
  deleting: boolean;
  onEdit: (e: ExpenseWithCategory) => void;
  onDuplicate: (e: ExpenseWithCategory) => void;
  onDelete: (e: ExpenseWithCategory) => void;
}) {
  return (
    <div className="flex justify-end gap-1">
      <Button
        size="icon"
        variant="ghost"
        className={size}
        title="Edit"
        aria-label="Edit expense"
        onClick={() => onEdit(expense)}
      >
        <Pencil className="h-3.5 w-3.5" />
      </Button>
      <Button
        size="icon"
        variant="ghost"
        className={size}
        title="Duplicate as a new expense dated today"
        aria-label="Duplicate expense"
        onClick={() => onDuplicate(expense)}
      >
        <Copy className="h-3.5 w-3.5" />
      </Button>
      <Button
        size="icon"
        variant="ghost"
        className={`${size} text-destructive hover:text-destructive`}
        title="Delete (you can undo)"
        aria-label="Delete expense"
        disabled={deleting}
        onClick={() => onDelete(expense)}
      >
        <Trash2 className="h-3.5 w-3.5" />
      </Button>
    </div>
  );
}

function summarize(list: ExpenseWithCategory[]) {
  const total = list.reduce((s, e) => s + Number(e.amount), 0);
  const count = list.length;
  const avg = count > 0 ? total / count : 0;
  return { total, count, avg };
}

function SummaryCard({
  icon,
  label,
  value,
  hint,
  delta,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  hint: string;
  delta?: Delta | null;
}) {
  return (
    <Card>
      <CardContent className="pt-5">
        <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {icon}
          {label}
        </div>
        <div className="mt-2 text-2xl font-semibold tabular-nums text-foreground">{value}</div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          <span>{hint}</span>
          {delta && <DeltaBadge delta={delta} />}
        </div>
      </CardContent>
    </Card>
  );
}
