import { supabase } from "@/integrations/supabase/client";
import type { Tables } from "@/integrations/supabase/types";

export type Category = Tables<"categories">;
export type MainCategory = Tables<"main_categories">;
export type Expense = Tables<"expenses">;
export type CategoryWithMain = Category & { main_category: MainCategory | null };
export type ExpenseWithCategory = Expense & { category: CategoryWithMain | null };
export type Income = Tables<"incomes">;

export async function fetchIncomes(): Promise<Income[]> {
  const { data, error } = await supabase
    .from("incomes")
    .select("*")
    .order("received_date", { ascending: false });
  if (error) throw error;
  return data ?? [];
}

export async function fetchMainCategories(): Promise<MainCategory[]> {
  const { data, error } = await supabase.from("main_categories").select("*").order("name");
  if (error) throw error;
  return data ?? [];
}

export async function fetchCategories(): Promise<CategoryWithMain[]> {
  const { data, error } = await supabase
    .from("categories")
    .select("*, main_category:main_categories(*)")
    .order("name");
  if (error) throw error;
  return (data ?? []) as CategoryWithMain[];
}

/**
 * Supabase caps each response (1000 rows by default, configurable server-side),
 * so expenses are fetched page by page until an empty page comes back.
 */
const EXPENSES_PAGE_SIZE = 1000;

export async function fetchExpenses(): Promise<ExpenseWithCategory[]> {
  const all: ExpenseWithCategory[] = [];
  for (let from = 0; ;) {
    const { data, error } = await supabase
      .from("expenses")
      .select("*, category:categories(*, main_category:main_categories(*))")
      .order("expense_date", { ascending: false })
      .order("created_at", { ascending: false })
      // Unique tie-breaker so pages never overlap or skip rows
      .order("id", { ascending: true })
      .range(from, from + EXPENSES_PAGE_SIZE - 1);
    if (error) throw error;
    const page = (data ?? []) as ExpenseWithCategory[];
    if (page.length === 0) return all;
    all.push(...page);
    // Advance by what actually came back, in case the server cap is below the page size
    from += page.length;
  }
}

// Lives in utils so code without the Supabase client (e.g. tests) can use it.
export { formatCurrency } from "@/lib/utils";

export function randomColor() {
  const palette = [
    "#ef4444",
    "#f97316",
    "#f59e0b",
    "#eab308",
    "#84cc16",
    "#22c55e",
    "#10b981",
    "#14b8a6",
    "#06b6d4",
    "#0ea5e9",
    "#3b82f6",
    "#6366f1",
    "#8b5cf6",
    "#a855f7",
    "#d946ef",
    "#ec4899",
    "#f43f5e",
  ];
  return palette[Math.floor(Math.random() * palette.length)];
}

export function randomDarkColor() {
  const palette = [
    "#0f172a",
    "#1e293b",
    "#334155",
    "#3f3f46",
    "#3f2d1d",
    "#5b21b6",
    "#7c2d12",
    "#134e4a",
    "#14532d",
    "#7f1d1d",
  ];
  return palette[Math.floor(Math.random() * palette.length)];
}

/** Local-time YYYY-MM-DD — toISOString() is UTC and gives yesterday's date before 04:00 in UTC+4. */
export function localIsoDate(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate(),
  ).padStart(2, "0")}`;
}

/** A category becomes a quick pick on its own once used more than this many times… */
export const FREQUENT_MIN_USES = 3;
/** …within this many days. */
export const FREQUENT_WINDOW_DAYS = 30;

export type QuickPick = { category: CategoryWithMain; pinned: boolean; recentUses: number };

/**
 * Categories offered as one-tap buttons when adding an expense: every pinned
 * (is_favorite) category, plus any used more than FREQUENT_MIN_USES times in the
 * last FREQUENT_WINDOW_DAYS days. Pinned first, then most used.
 */
export function quickPickCategories(
  categories: CategoryWithMain[],
  expenses: Pick<Expense, "category_id" | "expense_date">[],
): QuickPick[] {
  const since = new Date();
  since.setDate(since.getDate() - FREQUENT_WINDOW_DAYS);
  const sinceIso = localIsoDate(since);

  const uses = new Map<string, number>();
  for (const e of expenses) {
    if (e.expense_date >= sinceIso) uses.set(e.category_id, (uses.get(e.category_id) ?? 0) + 1);
  }

  return categories
    .map((category) => ({
      category,
      pinned: category.is_favorite,
      recentUses: uses.get(category.id) ?? 0,
    }))
    .filter((p) => p.pinned || p.recentUses > FREQUENT_MIN_USES)
    .sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        b.recentUses - a.recentUses ||
        a.category.name.localeCompare(b.category.name),
    );
}
