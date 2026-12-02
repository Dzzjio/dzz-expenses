# Revolut sync: review inbox

## Intent

The user pays mostly with a personal Revolut card, almost always in Czech crowns (CZK), and logs
every expense by hand in euros, because the app and the money periods are in €. They want what they
spend on Revolut to show up in the app on its own. They also want a check before anything counts:
the money-period card ("€X/day to make it") is only useful if totals are right, so a wrong
category or a doubled payment must not slip in silently. They may only open the app about once a
week, so new payments have to pile up until they get to them.

## Goals

1. **Automatic fetch.** Revolut transactions arrive in the app without the user doing anything: a
   timer about 4 times a day, plus a **Sync now** button.
2. **Review inbox.** Fetched payments wait in a "To review" list until the user ticks (✓) or
   dismisses (✕) each one. Nothing counts toward totals or money periods before that.
3. **Stacking.** The inbox keeps everything until it's handled, oldest first, with an
   **Accept all** button.
4. **Guessed categories.** Each payment comes in with the category the user last chose for that
   shop. A shop seen for the first time has no guess.
5. **Duplicate warning.** A payment that matches an expense already logged by hand is flagged as
   "Already logged?".
6. **Money from dad.** His money arrives as a euro top-up. Those rows show an **Add as money…**
   button that opens the existing Add money dialog with the amount and date filled in.
7. **Converted to €.** Payments in another currency (in practice CZK) are converted to € at that
   day's rate (chosen by the user). The inbox shows both amounts, e.g. `243.22 Kč → €9.99`.
8. **Reconnect.** When Revolut's consent runs out (every 180 days), the app shows a
   "Reconnect Revolut" banner, and after reconnecting it catches up on what it missed.

## Non-goals

- Auto-accepting anything, even with a confident category guess.
- Importing history from before the day the user connects. That history is already logged by hand.
- Banks other than Revolut in the UI. Enable Banking supports others, but there's no picker.
- Notifications or emails about new payments.
- Editing amounts or dates in the inbox. Accept, then edit the expense as usual.
- Revolut Business API, payments, or anything that moves money. The connection is read-only.

## Anti-goals

- Bank data changing totals without the user's review.
- The same bank transaction landing in the inbox twice, whether from overlapping syncs or a
  reconnect.
- The Enable Banking private key or session reaching the browser, the repo or the chat.
- The sync quietly stopping. The user must be able to see when it last worked and why it failed.

## Approaches

How the sync is triggered:

- A. A timer only: a Supabase Edge Function on a schedule, about 4 runs a day.
- **B. A timer plus a "Sync now" button (chosen by the user).** Same function, also callable from
  the inbox, so a payment can show up on demand.
- C. CSV statement import, with no bank connection. Simplest, but not automatic. This is the
  fallback if Enable Banking doesn't work with the user's Revolut. The inbox, the duplicate check
  and category memory would carry over unchanged.

How the payments land (chosen by the user): a **review inbox**, not straight-in expenses, because
wrong guesses and duplicates would quietly skew the money-period numbers.

Bank access: **Enable Banking** in its free restricted mode, which reads only the user's own linked
accounts. Revolut's own API is Business-only. GoCardless Bank Account Data no longer takes new
signups.

## How it works

### Where the code runs *(Claude's call)*

All bank logic lives in one Supabase Edge Function, `bank-sync` (Deno). There are three actions:

- `connect`: starts Enable Banking authorization (`POST /auth`, ASPSP = Revolut) and returns the
  Revolut approval URL. The browser goes there and comes back to `/review?code=…`.
- `finish`: swaps the code for a session (`POST /sessions`) and stores the session and account IDs.
- `sync`: fetches transactions for every linked account (CZK and EUR) and puts new ones in the
  inbox.

Enable Banking parameters, confirmed in the spike: ASPSP `{ name: "Revolut", country: "LT" }`
(Czech Republic fails with "Unable to start accounts linking"), `psu_type: "personal"`, and a
maximum consent of 180 days.

Callers:

- The browser calls it with the user's JWT, so it acts on that user only.
- pg_cron (through pg_net) calls `sync` every 6 hours with a shared `CRON_SECRET` header, and the
  function then syncs every active connection.

The function signs Enable Banking JWTs with the private key (RS256, `kid` = application ID). It reads
`ENABLEBANKING_APP_ID`, `ENABLEBANKING_PRIVATE_KEY` and `CRON_SECRET` from Supabase function
secrets. The user sets those secrets themselves, and they never go in the repo.

The TanStack server functions were the alternative, but the timer has to live in Supabase anyway,
and keeping all bank code in one place means one set of secrets.

### Data

New migration `supabase/migrations/<timestamp>_bank_sync.sql`, following the `incomes` pattern:
grants, RLS "users manage own …", and the `set_user_id_from_auth` trigger where the client inserts.
It is applied through the Supabase **SQL Editor**, never `supabase db push`.

```
bank_connections
  id, user_id
  session_id         text      -- Enable Banking session; never selected by the client
  accounts           jsonb     -- linked account uids (EUR only)
  valid_until        timestamptz
  status             text      -- 'active' | 'expired' | 'error'
  last_synced_at     timestamptz
  last_error         text null
  sync_from          date      -- first day to import = day of first connect
  created_at

bank_transactions            -- the inbox
  id, user_id, connection_id
  external_id        text      -- entry_reference (Revolut sends no transaction_id)
  unique (user_id, external_id)
  paid_on            date      -- booking_date (Revolut sends no transaction_date)
  amount             numeric   -- in €, always positive; converted when the original isn't EUR
  original_amount    numeric   -- as the bank sent it, e.g. 243.22
  original_currency  text      -- e.g. 'CZK'
  rate               numeric   -- original → EUR rate used; 1 for EUR
  kind               text      -- bank_transaction_code.code, e.g. 'CARD_PAYMENT'
  direction          text      -- 'out' | 'in'
  counterparty       text      -- shop name, or sender for incoming
  raw                jsonb     -- the full bank record, for debugging and later rules
  status             text      -- 'pending' | 'accepted' | 'ignored'
  expense_id         uuid null → expenses on delete set null
  income_id          uuid null → incomes on delete set null
  created_at

merchant_categories          -- category memory
  user_id, merchant_key (normalized counterparty), category_id → categories on delete cascade
  primary key (user_id, merchant_key)
  updated_at
```

Only the Edge Function (with the service role) writes `bank_connections` and inserts into
`bank_transactions`. The client reads connection status (not `session_id`), and updates inbox rows
and `merchant_categories`.

### Sync rules

- **Window:** `date_from` is the later of `sync_from` and (latest `paid_on` already stored − 3 days).
  The overlap catches late-booking payments; the unique key drops repeats. Page through
  `continuation_key` until done.
- **Pending vs booked (open, settled by re-running the spike on Dec 3).** Card payments show as
  `PDNG` the same day and `BOOK` the next day. If a pending payment keeps the same
  `entry_reference` once booked, import pending payments too, so they show the same day, and
  update the amount when they book. If the ID changes, import booked only, which means about a
  1-day delay.
- **What goes into the inbox**, by `bank_transaction_code.code` and direction (the spike saw 45
  days, about 250 transactions):

  | Code | Direction | Seen | Handling |
  |---|---|---|---|
  | `CARD_PAYMENT` | out | 222 | expense candidate |
  | `TRANSFER` | out | 13 | expense candidate (often a share of a bill) |
  | `TOPUP` | in, EUR, remittance starts "Apple Pay Top-Up" | 2 | money candidate (dad) |
  | `TOPUP` | in, other (e.g. "From investment account") | 1 | skip |
  | `EXCHANGE` | both | 16 | skip (EUR→CZK moves) |
  | `CARD_REFUND` | in | 1 | skip for now *(Claude's call)* |
  | anything else | out | 0 | expense candidate (safer to show than to lose) |
  | anything else | in | 0 | skip |

- **Currency conversion (user's choice: A).** At sync time, a non-EUR row gets that day's rate
  from Frankfurter (ECB data, free, no key):
  `GET https://api.frankfurter.dev/v1/{paid_on}?base={currency}&symbols=EUR`. Weekends and holidays
  return the last business day's rate, which is fine. `amount = round(original × rate, 2)`. If the
  rate service is down, the row waits for the next sync rather than being stored without a € amount.
  An accepted expense's description keeps the original amount: `Wolt (243.22 Kč)`
  *(Claude's call: no new currency columns on `expenses`)*.
- **No category hints from the bank.** `merchant_category_code` is always null, so category
  memory is the only guess.
- **Expiry:** an expired or invalid session sets `status = 'expired'`. Other failures set
  `status = 'error'` with `last_error`. Every run updates `last_synced_at` on success.
- **Rate limits:** the timer is "unattended" (about 4 a day is the PSD2 norm). "Sync now" is
  user-present. If Enable Banking still limits it, the button shows the error instead of failing
  silently.

### Inbox behavior

- **Category guess:** look up `merchant_categories` by normalized counterparty (lowercase, trimmed,
  digits and store numbers stripped *(builder refines)*). With no match, the category is empty and ✓
  stays disabled until one is picked.
- **✓ Accept:**
  - Creates an expense `{amount, category_id, expense_date: paid_on, description: counterparty}`.
  - Marks the row `accepted` with its `expense_id`.
  - Upserts `merchant_categories`.
  - One Postgres function (`accept_bank_transaction(tx_id, category_id)`) does all three
    atomically *(Claude's call)*.
- **✕ Ignore:** marks the row `ignored`, with an Undo toast like the existing undo-delete.
- **Already logged?** A pending outgoing row is flagged when an expense not linked to any bank row
  has an `expense_date` within ±1 day and an amount within 3% or €0.30 of it, whichever is larger.
  Hand-logged amounts were converted by the user, so they won't match to the cent. The flag offers two choices:
  - **Same one:** ignores the row and links it to that expense.
  - **Add anyway:** accepts it normally.
- **Accept all:** accepts every pending outgoing row that has a category and no duplicate flag.
  The rest stay.
- **Incoming rows:**
  - **Add as money…** opens `IncomeDialog` prefilled (amount, received = `paid_on`). Saving links
    `income_id` and marks the row accepted.
  - **✕** ignores it.

### UI

**Home page:** a compact card next to the money card, shown only when a connection exists or rows
are pending:

```
┌ 14 payments to review →  ·  synced 2h ago ┐
```

It also shows the "Reconnect Revolut" banner when the connection has expired.

**New page `/review`** *(Claude's call: a page, not an inline home list, because a week can
pile up 15+ rows)*:

```
Review                         [Sync now]  Revolut · synced 2h ago
──────────────────────────────────────────────────────────────
Dec 1   Wolt     243.22 Kč → €9.99   [Food ▾]        ✓ ✕
Dec 1   Billa 168  47.70 Kč → €1.96  [Groceries ▾]   ✓ ✕
        ⚠ Already logged? €2.00 Groceries, Dec 1  [Same one] [Add anyway]
Nov 7   Top-up (dad)       +€1,278.42  [Add as money…]  ✕
…
                                   [✓ Accept all 12]
```

- Not connected: a **Connect Revolut** button with one line on what it does.
- Expired: **Reconnect Revolut**.
- Error: the error text and the time of the last good sync.
- A **Disconnect** button ends the Enable Banking session (`DELETE /sessions/{id}`) and removes the
  connection. Inbox rows stay.

## Spike results (Dec 2)

The spike ran against the user's real account: an Enable Banking app in Production, Active,
restricted mode, with Revolut linked under Lithuania. The findings are folded into the sections
above:
- Two accounts: CZK (everyday spending, about 5 card payments a day) and EUR (dad's top-ups, then
  exchanges to CZK).
- Fields present: `entry_reference`, `booking_date`, `status`, `credit_debit_indicator`,
  `transaction_amount`, `creditor.name` and `remittance_information` (both the shop name),
  `bank_transaction_code.code`, `exchange_rate` (on exchanges only).
- Fields always empty: `transaction_id`, `transaction_date`, `merchant_category_code`.
- Shop names are usable as they are ("Albert Vam Dekuje", "Billa 168", "Nyx*cccoffeesro",
  "Coca-Cola 1802696015"). Normalizing strips trailing store numbers and a `Nyx*`-style processor
  prefix.

Still open: pending → booked ID stability (see Sync rules).

## Spike setup (done)

The user registers an Enable Banking application in the Production environment, keeps the
private key outside the repo, and links their Revolut in the Enable Banking control panel. The
application's allowed redirect URLs must include the app's `/review` page, both the live site and
`http://localhost:<dev port>/review`. Then a
throwaway local script (in the scratchpad, not the repo) lists the last ~30 transactions and
settles these points:

- Which ASPSP name and country Revolut appears under for this user.
- Whether pending transactions are returned, and whether their IDs survive booking.
- The field names in use: `transaction_date`, `creditor.name`, `remittance_information`,
  `merchant_category_code`.
- What top-ups, transfers between pockets and exchanges look like, which gives the skip rule.
- How the dad's transfers look (sender name, direction).

The spike's findings update the "Sync rules" section before planning.

## Left to the builder

- Exact styling per theme, matching the money card and existing dialogs.
- Query keys: `["bank-transactions", user?.id]` and `["bank-connection", user?.id]`. Accept
  invalidates `["expenses"]` too, and Add as money invalidates `["incomes"]`.
- Merchant-name normalization details.
- Deployment: `supabase functions deploy bank-sync` (safe, unlike `db push`), or through Lovable if
  it deploys functions from the repo. The cron job SQL goes in the SQL Editor.
- Unit tests (bun) for the pure parts: transaction → inbox-row mapping, the skip-rule table, € conversion and rounding, duplicate
  matching, merchant normalization, and the `date_from` window.
