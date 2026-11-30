# Money periods: expected vs actual

## Intent

The user receives money (from their dad) irregularly, about once or twice a month. They want to log each
payment along with how long they expect it to last, watch how it's going while the period runs, and
afterwards see whether their expectation matched reality. Today the app tracks spending only. There
is no concept of money coming in.

## Goals

1. **Log money received:** amount, date received, expected end date. There is one source (the user's
   dad), so there's no note or source field.
2. **Live card on the home page** for the current period: time elapsed vs money spent, spent/left,
   projected run-out date, a daily allowance ("€210 left for 19 days → €11/day") and the actual
   average daily spend so far.
3. **History:** every past period with expected vs actual side by side.

## Non-goals

- No "what if" calculator (explicitly declined). The daily allowance lives only on the live card.
- Leftovers are **not** carried over. Each payment starts fresh from its own amount.
- No end-of-period popup or notification. History shows the verdict.
- No tagging of expenses to a payment or money source. All expenses count.
- No inclusion in the Excel export.

## Anti-goals

- Making the user assign each expense to a payment.
- The card and the history disagreeing about the same period's numbers. Both must use one shared
  calculation.

## Approaches

- **A. New `incomes` table; periods and results computed on the client from incomes + expenses
  (chosen).** Edits to past expenses or payments are reflected automatically, nothing goes stale, and
  it follows the existing pattern (`src/lib/summary.ts` computes rollups client-side from all
  expenses).
- B. Persist each period's computed result (actual end, leftover) in the DB. Rejected: results go
  stale whenever an expense is edited, added late or deleted.
- C. Store payments in localStorage. Rejected: doesn't sync across devices and is lost on sign-out.
  Every other piece of data is in Supabase.

The user handed over the how ("go ahead"), so A is Claude's call.

## Decided rules (from the conversation)

- **Period window:** starts on `received_date` and ends on `expected_end_date` **or** the day before
  the next payment's `received_date`, whichever comes first.
- **Cut short:** if the next payment arrives before `expected_end_date`, the period closes early and
  history marks it "cut short", showing what was left.
- **Which expenses count:** every expense whose `expense_date` falls inside the window (inclusive).
- **Ran out:** the first date on which cumulative spend in the window reaches the amount (≥).
  Spending after that still counts toward "spent" and shows as overspend.
- **Leftover:** `amount − spent`. Shown in history, never carried forward.

## Data

New migration `supabase/migrations/<timestamp>_incomes.sql`, following the existing table pattern:

```
incomes
  id                 uuid pk default gen_random_uuid()
  user_id            uuid not null → auth.users on delete cascade
  amount             numeric not null, check (amount > 0)
  received_date      date not null default current_date
  expected_end_date  date not null, check (expected_end_date >= received_date)
  created_at         timestamptz not null default now()
```

RLS "users manage own incomes" (same as expenses), grants to `authenticated`/`service_role`, the
`set_user_id_from_auth` BEFORE INSERT trigger, and an index on `(user_id, received_date)`. Add the
table to `src/integrations/supabase/types.ts` by hand to match.

## Calculation: `src/lib/periods.ts`

Pure functions, no React:

`buildPeriods(incomes, expenses, today) → Period[]` sorts incomes by `received_date` (then
`created_at`) and computes the window for each. Per period:

- `start`, `expectedEnd`, `end` (actual window end), `cutShort` (boolean)
- `status`: `active` (today within window) | `upcoming` (start > today) | `ended`
- `spent`, `left` (= amount − spent, may be negative), `ranOutOn` (date | null)
- `daysTotal` = start→expectedEnd inclusive; `daysElapsed` = start→min(today, end) inclusive
- `avgDaily` = spent / daysElapsed
- Active only: `daysRemaining` = today→end inclusive; `dailyAllowance` = max(left, 0) /
  daysRemaining; `projectedRunOut` = today + left / avgDaily (null if avgDaily is 0 or left ≤ 0)
- `verdict` for ended periods, one of:
  - lasted: "Lasted the full N days · €X left"
  - ran out: "Ran out <date> · N days early" (+ overspend amount if any)
  - cut short: "Next money came <date> · €X left"

## UI

**Home page (`src/routes/index.tsx`).** A new card above the date-range filter. It ignores the range
filter, because it is always about the current period.

```
┌─ Money · €400 · Dec 1 – Dec 31 ─────────────┐
│ Day 12 of 31                                │
│ Time   ████████░░░░░░░░░░░░  39%            │
│ Money  ███████████░░░░░░░░░  56%  ⚠ ahead   │
│ €224 spent · €176 left                      │
│ €8.80/day to make it · you average €18.67   │
│ At this pace you run out around Dec 21      │
└─────────────────────────────────────────────┘
```

- The warning shows when money % > time %.
- If `left ≤ 0`: show "Ran out <date> · €X over" instead of the allowance and projection lines.
- With no active period, a slim card: "No money period running" + an **Add money** button.
- Header gets a **Money** button linking to the new page.

**New page `/money` (`src/routes/money.tsx`).**

- **Add money** dialog: amount, received date (default today), expected duration with quick picks
  (1 week / 2 weeks / 1 month) or a custom end date. Edit and delete from the list.
- **History list**, newest first. Per row: amount, received → expected end, actual end,
  spent, left/over, avg/day, verdict. Active and upcoming periods appear at the top with a status
  badge.

## Left to the builder

- Exact styling to match the active theme (the app has several themes, e.g. arcade and Classic).
- Validation messages in the dialog (end before start, amount ≤ 0), matching the existing dialogs.
- Query key `["incomes", user?.id]`; invalidate it on add/edit/delete, alongside how expenses work.
- Two payments on the same date: the earlier one (by `created_at`) gets an empty window and is
  shown as "cut short, nothing spent". Rare enough that no special handling is needed. *(Claude's
  call)*
- Spending in gaps between periods (after one expected end, before the next payment) belongs to no
  period and isn't shown on this feature. *(Claude's call)*
- Unit-test `buildPeriods` if a test setup is added. The project has none today.
