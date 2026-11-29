# Money Periods Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the user log money received with an expected end date, show a live card for the current period on the home page, and list past periods with expected vs actual on a new `/money` page.

**Architecture:** A new Supabase table `incomes` stores payments. A pure module `src/lib/periods.ts` turns incomes + expenses + today into `Period` objects. The home card and the history page both read from it, so their numbers always agree. Nothing derived is stored.

**Tech Stack:** TanStack Start/Router, React Query, Supabase, shadcn/ui, Tailwind, `bun test` (built in, no new dependency).

**Spec:** `docs/superpowers/specs/2026-11-28-money-periods-design.md`

## Global Constraints

- Work on branch `feat/money-periods`, not `main` (main syncs to Lovable). Never force-push or rewrite pushed history.
- No new npm dependencies.
- Dates are `YYYY-MM-DD` strings everywhere. "Today" comes from `localIsoDate()` in `src/lib/expenses.ts`, never `toISOString()`.
- Money is shown with `formatCurrency()` from `src/lib/expenses.ts` (EUR).
- Leftovers are never carried into the next period. There is no note/source field.
- The home card ignores the home page's date-range filter.

## Review Focus

1. Two payments on the same `received_date`: the earlier one (by `created_at`) has an empty window. No NaN/Infinity anywhere (avg, allowance, %). Tested in Task 1.
2. Expenses dated exactly on the window's first and last day count; the day after `end` does not. Tested in Task 1.
3. Spend that exactly equals the amount means "ran out" on that date. Tested in Task 1.
4. A payment with a future `received_date` is `upcoming`. It must not show as the active card, and the previous period's window ends the day before it. Tested in Task 1.
5. Around midnight in UTC+4 the active period must use the local date (see Global Constraints). Enforced by callers passing `localIsoDate()`. Checked in the Task 4 review.

---

### Task 1: Period calculation (`src/lib/periods.ts`)

**Files:**
- Create: `src/lib/periods.ts`
- Create: `tests/periods.test.ts` (outside `src/` so `bun:test` types don't enter the app's tsconfig)
- Modify: `package.json` (add `"test": "bun test"` to `scripts`)

**Interfaces:**
- Consumes: nothing. Define `Income` locally as the row shape below so this task doesn't depend on Task 2's types. Task 2 makes `Tables<"incomes">` structurally identical.
- Produces:

```ts
export type IncomeRow = {
  id: string; user_id: string; amount: number;
  received_date: string; expected_end_date: string; created_at: string;
};
export type PeriodStatus = "active" | "upcoming" | "ended";
export type PeriodOutcome = "lasted" | "ran-out" | "cut-short";
export interface Period {
  income: IncomeRow;
  start: string;            // = received_date
  expectedEnd: string;      // = expected_end_date
  end: string;              // min(expectedEnd, nextStart - 1 day); may be < start (empty window)
  cutShort: boolean;        // end < expectedEnd because the next payment arrived
  status: PeriodStatus;     // upcoming: start > today; active: start <= today <= end; else ended
  spent: number;            // sum of expenses with start <= expense_date <= end
  left: number;             // amount - spent (may be negative)
  ranOutOn: string | null;  // first date cumulative spend >= amount
  daysTotal: number;        // start..expectedEnd inclusive
  daysElapsed: number;      // start..min(today, end) inclusive; 0 if upcoming or empty
  avgDaily: number;         // spent / daysElapsed, 0 when daysElapsed is 0
  daysRemaining: number;    // active only: today..end inclusive; else 0
  dailyAllowance: number;   // active only: max(left, 0) / daysRemaining; else 0
  projectedRunOut: string | null; // active, left > 0, avgDaily > 0: addDays(today, floor(left / avgDaily))
  outcome: PeriodOutcome | null;  // ended only: ranOutOn ? "ran-out" : cutShort ? "cut-short" : "lasted"
}
export function addDays(iso: string, n: number): string;
export function daysInclusive(from: string, to: string): number; // 0 if to < from
export function buildPeriods(
  incomes: IncomeRow[],
  expenses: { amount: number; expense_date: string }[],
  today: string,
): Period[]; // newest start first
export function activePeriod(periods: Period[]): Period | null;
export function periodVerdict(p: Period): string; // "" unless ended
```

Date math uses `Date.UTC` on the parsed parts (no DST drift). Sort incomes ascending by `received_date`, then `created_at`, to compute each `end` from the next one, then reverse.

Verdict copy (exact; dates formatted `toLocaleDateString(undefined, { month: "short", day: "numeric" })`, money via `formatCurrency`):
- lasted: `Lasted the full ${daysTotal} days · ${left} left`
- ran-out: `Ran out ${ranOutOn} · ${n} days early` where n = daysInclusive(ranOutOn, expectedEnd) - 1; append ` · ${-left} over` when left < 0; when n is 0 use `Ran out ${ranOutOn} · on the last day`
- cut-short: `Next money came ${nextStart} · ${left} left` where nextStart = addDays(end, 1)

- [ ] **Step 1: Write the failing tests** in `tests/periods.test.ts` (import from `../src/lib/periods`). Use helper `inc(id, amount, received, expectedEnd, created = "2026-01-01T00:00:00Z")`.

```ts
test("daysInclusive / addDays", () => {
  expect(daysInclusive("2026-12-01", "2026-12-31")).toBe(31);
  expect(daysInclusive("2026-12-02", "2026-12-01")).toBe(0);
  expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  expect(addDays("2026-03-29", 1)).toBe("2026-03-30"); // DST week in EU
});

test("active period: card numbers from the spec example", () => {
  // €400, Dec 1–31, today Dec 12, €224 spent
  const [p] = buildPeriods([inc("a", 400, "2026-12-01", "2026-12-31")],
    [{ amount: 224, expense_date: "2026-12-05" }], "2026-12-12");
  expect(p.status).toBe("active");
  expect(p.daysTotal).toBe(31);
  expect(p.daysElapsed).toBe(12);
  expect(p.left).toBe(176);
  expect(p.daysRemaining).toBe(20);
  expect(p.dailyAllowance).toBeCloseTo(8.8);
  expect(p.avgDaily).toBeCloseTo(18.667, 2);
  expect(p.projectedRunOut).toBe("2026-12-21");
  expect(p.outcome).toBeNull();
});

test("window boundaries are inclusive", () => {
  const [p] = buildPeriods([inc("a", 100, "2026-12-01", "2026-12-10")], [
    { amount: 1, expense_date: "2026-11-30" },
    { amount: 2, expense_date: "2026-12-01" },
    { amount: 4, expense_date: "2026-12-10" },
    { amount: 8, expense_date: "2026-12-11" },
  ], "2026-12-20");
  expect(p.spent).toBe(6);
});

test("lasted", () => {
  const [p] = buildPeriods([inc("a", 100, "2026-12-01", "2026-12-10")],
    [{ amount: 55, expense_date: "2026-12-03" }], "2026-12-20");
  expect(p.status).toBe("ended");
  expect(p.outcome).toBe("lasted");
  expect(p.left).toBe(45);
  expect(p.daysElapsed).toBe(10);
});

test("ran out exactly on the amount, with overspend after", () => {
  const [p] = buildPeriods([inc("a", 100, "2026-12-01", "2026-12-31")], [
    { amount: 60, expense_date: "2026-12-05" },
    { amount: 40, expense_date: "2026-12-22" },
    { amount: 10, expense_date: "2026-12-25" },
  ], "2027-01-05");
  expect(p.ranOutOn).toBe("2026-12-22");
  expect(p.outcome).toBe("ran-out");
  expect(p.left).toBe(-10);
  expect(periodVerdict(p)).toContain("9 days early");
});

test("next payment cuts the previous period short; no carry-over", () => {
  const periods = buildPeriods([
    inc("a", 200, "2026-12-01", "2026-12-31"),
    inc("b", 200, "2026-12-15", "2026-12-31"),
  ], [{ amount: 120, expense_date: "2026-12-10" }, { amount: 30, expense_date: "2026-12-15" }], "2026-12-20");
  const [b, a] = periods; // newest first
  expect(a.end).toBe("2026-12-14");
  expect(a.cutShort).toBe(true);
  expect(a.outcome).toBe("cut-short");
  expect(a.left).toBe(80);
  expect(b.status).toBe("active");
  expect(b.spent).toBe(30);
  expect(b.left).toBe(170); // not 250
});

test("same-day payments: earlier one is empty, no NaN", () => {
  const [b, a] = buildPeriods([
    inc("a", 100, "2026-12-01", "2026-12-31", "2026-12-01T08:00:00Z"),
    inc("b", 100, "2026-12-01", "2026-12-31", "2026-12-01T09:00:00Z"),
  ], [{ amount: 10, expense_date: "2026-12-01" }], "2026-12-05");
  expect(a.income.id).toBe("a");
  expect(a.spent).toBe(0);
  expect(a.daysElapsed).toBe(0);
  expect(a.avgDaily).toBe(0);
  expect(a.outcome).toBe("cut-short");
  expect(b.spent).toBe(10);
});

test("future payment is upcoming and bounds the current one", () => {
  const periods = buildPeriods([
    inc("a", 100, "2026-12-01", "2026-12-31"),
    inc("b", 100, "2026-12-20", "2027-01-20"),
  ], [], "2026-12-10");
  expect(periods[0].status).toBe("upcoming");
  expect(periods[0].daysElapsed).toBe(0);
  expect(periods[1].end).toBe("2026-12-19");
  expect(activePeriod(periods)?.income.id).toBe("a");
});

test("gap after expected end: no active period", () => {
  const periods = buildPeriods([inc("a", 100, "2026-12-01", "2026-12-10")], [], "2026-12-15");
  expect(activePeriod(periods)).toBeNull();
});

test("active with nothing spent: no projection, allowance = amount / days left", () => {
  const [p] = buildPeriods([inc("a", 100, "2026-12-01", "2026-12-10")], [], "2026-12-01");
  expect(p.projectedRunOut).toBeNull();
  expect(p.dailyAllowance).toBeCloseTo(10);
});
```

- [ ] **Step 2: Run and verify they fail.** Run: `bun test tests/periods.test.ts`. Expected: FAIL (cannot resolve `../src/lib/periods`).
- [ ] **Step 3: Implement `src/lib/periods.ts`** with the Interfaces above. Import only `formatCurrency` from `@/lib/expenses`. If bun can't resolve the `@/` alias, use a relative `./expenses` import; check that importing it doesn't pull in the Supabase client at test time. If it does, move `formatCurrency` into `src/lib/utils.ts`, re-export it from `expenses.ts`, and import it from there.
- [ ] **Step 4: Run and verify they pass.** Run: `bun test`. Expected: all tests pass.
- [ ] **Step 5: Commit.**

```bash
git add src/lib/periods.ts tests/periods.test.ts package.json
git commit -m "feat: add money period calculation"
```

### Task 2: `incomes` table, types and data access

**Files:**
- Create: `supabase/migrations/20261128120000_incomes.sql`
- Modify: `src/integrations/supabase/types.ts` (add `incomes` under `public.Tables`, alphabetically before `main_categories`)
- Modify: `src/lib/expenses.ts` (add `Income` type and `fetchIncomes`)

**Interfaces:**
- Produces: `export type Income = Tables<"incomes">` (structurally equal to `IncomeRow`) and `export async function fetchIncomes(): Promise<Income[]>` (ordered by `received_date` desc). Query key `["incomes", user?.id]`.

- [ ] **Step 1: Write the migration.** It has the columns from the spec's Data section: `amount numeric not null check (amount > 0)`, `expected_end_date date not null`, and a table check `expected_end_date >= received_date`. Follow the pattern of the `main_categories` block in `20260722142731_*.sql`: grants, RLS policy `"Users manage own incomes"`, `BEFORE INSERT` trigger `set_user_id_incomes` executing `public.set_user_id_from_auth()`, plus `CREATE INDEX incomes_user_received_idx ON public.incomes(user_id, received_date)`.
- [ ] **Step 2: Add types.** Row: `amount: number; created_at: string; expected_end_date: string; id: string; received_date: string; user_id: string`. Insert: same, with `created_at`, `id` and `received_date` optional. Update: all optional. `Relationships: []`.
- [ ] **Step 3: Add `fetchIncomes`** next to `fetchMainCategories`, same error handling.
- [ ] **Step 4: Apply the migration.** **Ask the user first.** This changes their live database. Run `supabase db push` only once they say yes; otherwise leave it for Lovable/the user. Expected: `Applying migration 20261128120000_incomes.sql... Finished`.
- [ ] **Step 5: Verify types compile.** Run: `bunx tsc --noEmit -p .`. Expected: no new errors in `expenses.ts` or `types.ts` (compare against `git stash` baseline if the project already has errors).
- [ ] **Step 6: Commit.**

```bash
git add supabase/migrations/20261128120000_incomes.sql src/integrations/supabase/types.ts src/lib/expenses.ts
git commit -m "feat: add incomes table"
```

### Task 3: `/money` page with add/edit/delete and history

**Files:**
- Create: `src/components/money/IncomeDialog.tsx`
- Create: `src/routes/money.tsx`
- Modify: `src/routeTree.gen.ts` (regenerated by the router plugin during `vite build`/`vite dev`; commit the result)

**Interfaces:**
- Consumes: `fetchIncomes`, `Income` (Task 2); `buildPeriods`, `periodVerdict`, `Period` (Task 1); `fetchExpenses`, `localIsoDate`, `formatCurrency`.
- Produces: `IncomeDialog({ open, onOpenChange, income }: { open: boolean; onOpenChange: (o: boolean) => void; income: Income | null })`, used again by Task 4. Route path `/money`.

- [ ] **Step 1: Build `IncomeDialog`**, modelled on `ExpenseDialog.tsx` (useMutation, `insert(payload as never)` / `update(...).eq("id")`, `toast.success`, invalidate `["incomes"]`). Fields: Amount; Received (date input, default `localIsoDate()`); "Should last" toggle with `1 week` (+6 days), `2 weeks` (+13 days), `1 month` (same day next month minus 1 day), `Custom` (date input), each computing `expected_end_date` from the received date. Inline errors: `"Enter an amount above 0."` and `"The end date must be on or after the received date."`. Disable Save while either error is showing. Toasts: `"Money added"` / `"Money updated"`.
- [ ] **Step 2: Build the `/money` route**, following `summary.tsx` for the header (Back link to `/`, title `Money`, subtitle `What came in and how long it lasted`), auth redirect and `ssr: false`. An **Add money** button opens the dialog. The list comes from `buildPeriods(incomes, expenses, localIsoDate())`, one card/row per period: amount, `start → expectedEnd`, status badge (`Active`/`Upcoming`/`Ended`), spent, left (or "€X over" in destructive color), avg/day, `periodVerdict(p)` for ended ones, and Edit/Delete icon buttons. Delete confirms with the existing `AlertDialog` component, then toasts `"Money removed"`. Empty state: `No money logged yet.` with the Add button.
- [ ] **Step 3: Build and check.** Run: `bun run build`. Expected: succeeds, and `src/routeTree.gen.ts` now includes `/money`.
- [ ] **Step 4: Manual check** (after the Task 2 migration is applied): `bun run dev`, open `/money`, add €400 from Dec 1 for 1 month (end shows Dec 31), edit it, then add a second payment on Dec 15 and confirm the first one shows "Next money came Dec 15 · … left". Delete one.
- [ ] **Step 5: Commit.**

```bash
git add src/components/money/IncomeDialog.tsx src/routes/money.tsx src/routeTree.gen.ts
git commit -m "feat: add money page with payment history"
```

### Task 4: Home page card and header link

**Files:**
- Create: `src/components/money/MoneyPeriodCard.tsx`
- Modify: `src/routes/index.tsx` (header buttons near line 427; new section before `{/* Global timeline filter */}` near line 463; incomes query next to the expenses query near line 194)

**Interfaces:**
- Consumes: `activePeriod`, `buildPeriods`, `Period` (Task 1); `fetchIncomes` (Task 2); `IncomeDialog` (Task 3).
- Produces: `MoneyPeriodCard({ period, onAdd }: { period: Period | null; onAdd: () => void })`.

- [ ] **Step 1: Build `MoneyPeriodCard`** using the spec's UI sketch. Title `Money · ${amount} · ${start} – ${expectedEnd}`, then `Day ${daysElapsed} of ${daysTotal}`. Two `Progress` bars (`src/components/ui/progress`): Time = daysElapsed/daysTotal, Money = spent/amount (both clamped to 100). Show an `ahead` warning when money % > time %. Line `${spent} spent · ${left} left`. Line `${dailyAllowance}/day to make it · you average ${avgDaily}`. Line `At this pace you run out around ${projectedRunOut}` (omit when null). When `left <= 0`, replace the last two lines with `Ran out ${ranOutOn} · ${-left} over`. When `period` is null: a slim card reading `No money period running` with an **Add money** button calling `onAdd`.
- [ ] **Step 2: Wire it into `index.tsx`.** Add a `useQuery` for incomes (`["incomes", user?.id]`, `enabled: !!user`). Compute `useMemo(() => activePeriod(buildPeriods(incomes, expenses, localIsoDate())), …)`, render the card in a `<section className="mt-6">` above the timeline filter, and own an `IncomeDialog` with `income={null}`. Add a header button `<Link to="/money"><Wallet …/> Money</Link>` before Summary (`Wallet` is already imported).
- [ ] **Step 3: Build and lint.** Run: `bun run build && bun run lint`. Expected: build succeeds, no new lint errors in the touched files.
- [ ] **Step 4: Manual check:** with an active payment, the card numbers match the same period's row on `/money`. Changing the home date-range filter doesn't change the card. Adding an expense updates the card without a reload. Check light and dark themes at phone width.
- [ ] **Step 5: Commit.**

```bash
git add src/components/money/MoneyPeriodCard.tsx src/routes/index.tsx
git commit -m "feat: show current money period on the home page"
```
