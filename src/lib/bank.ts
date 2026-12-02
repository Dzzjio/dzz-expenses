/**
 * Review-inbox helpers: category memory, "Already logged?" matching and the
 * description an accepted payment gets. Pure: no Supabase or React imports.
 */

/** Shop name → the key category memory is stored under ("Billa 168" → "billa"). */
export function merchantKey(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/^[a-z]{2,5}\*/, "") // card-processor prefix, e.g. "Nyx*"
    .replace(/(\s+\d+)+$/, "") // store numbers, e.g. "Billa 168"
    .replace(/\s+/g, " ")
    .trim();
}

export function guessCategory(
  counterparty: string,
  memory: Map<string, string>,
  categoryIds: Set<string>,
): string | null {
  const id = memory.get(merchantKey(counterparty));
  return id && categoryIds.has(id) ? id : null;
}

const DAY_MS = 86_400_000;
const dayNumber = (iso: string) => {
  const [y, m, d] = iso.split("-").map(Number);
  return Date.UTC(y, m - 1, d) / DAY_MS;
};

type ExpenseLike = { id: string; amount: number; expense_date: string };

/**
 * A hand-logged expense that is probably this bank payment: within a day, and
 * within 3% or €0.30 (whichever is larger), since the user converted it by hand.
 */
export function findDuplicate<E extends ExpenseLike>(
  row: { amount: number; paid_on: string },
  expenses: E[],
  linkedExpenseIds: Set<string>,
): E | null {
  const day = dayNumber(row.paid_on);
  const tolerance = Math.max(row.amount * 0.03, 0.3);
  let best: E | null = null;
  let bestGap = Infinity;
  for (const e of expenses) {
    if (linkedExpenseIds.has(e.id)) continue;
    if (Math.abs(dayNumber(e.expense_date) - day) > 1) continue;
    const gap = Math.abs(Number(e.amount) - row.amount);
    // Compare in cents so 9.99 vs 10.29 isn't lost to float noise at the edge.
    if (Math.round(gap * 100) > Math.round(tolerance * 100)) continue;
    if (gap < bestGap) {
      best = e;
      bestGap = gap;
    }
  }
  return best;
}

export function currencyLabel(code: string): string {
  return code === "CZK" ? "Kč" : code;
}

/** "Wolt (243.22 Kč)" for other currencies; just the shop name for euros. */
export function expenseDescription(row: {
  counterparty: string;
  original_amount: number;
  original_currency: string;
}): string {
  if (row.original_currency === "EUR") return row.counterparty;
  return `${row.counterparty} (${Number(row.original_amount).toFixed(2)} ${currencyLabel(row.original_currency)})`;
}

/** "synced 2h ago" for the sync status line. */
export function syncedAgo(iso: string | null, now: number = Date.now()): string {
  if (!iso) return "never synced";
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "synced just now";
  if (minutes < 60) return `synced ${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `synced ${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `synced ${days} ${days === 1 ? "day" : "days"} ago`;
}
