# Revolut sync: review inbox

## Intent

The user pays mostly with a personal Revolut card and logs every expense by hand. They want what they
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
6. **Money from dad.** Incoming transfers show an **Add as money…** button that opens the existing
   Add money dialog with the amount and date filled in.
7. **Reconnect.** When Revolut's consent runs out (every few months), the app shows a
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
- `sync`: fetches transactions for every linked EUR account and puts new ones in the inbox.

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
  external_id        text      -- Enable Banking transaction id / entry reference
  unique (user_id, external_id)
  paid_on            date      -- transaction_date if present, else booking_date
  amount             numeric   -- always positive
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
- **Booked transactions only** *(Claude's call, to revisit after the spike)*. Pending card
  payments can change amount or ID when they book, and that would cause duplicates. The cost: a
  card payment appears once Revolut books it, usually the same day and sometimes 1–2 days later.
- **What goes into the inbox:**
  - Outgoing payments become expense candidates.
  - Incoming transfers become "money" candidates.
  - Top-ups, transfers between the user's own pockets and exchanges are skipped. The exact rule
    comes from what the spike shows those look like.
- **EUR accounts only** *(Claude's call)*. The app formats everything as EUR.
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
  has the same amount and an `expense_date` within ±1 day. The flag offers two choices:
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
Nov 25  Lidl          €23.40  [Groceries ▾]      ✓ ✕
Nov 25  Bolt           €6.80  [Transport ▾]      ✓ ✕
        ⚠ Already logged? €6.80 Bolt, Nov 25  [Same one] [Add anyway]
Nov 27  From Dad    +€300.00  [Add as money…]      ✕
…
                                   [✓ Accept all 12]
```

- Not connected: a **Connect Revolut** button with one line on what it does.
- Expired: **Reconnect Revolut**.
- Error: the error text and the time of the last good sync.
- A **Disconnect** button ends the Enable Banking session (`DELETE /sessions/{id}`) and removes the
  connection. Inbox rows stay.

## Before building: spike *(agreed in conversation as the first step)*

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
- Unit tests (bun) for the pure parts: transaction → inbox-row mapping, skip rules, duplicate
  matching, merchant normalization, and the `date_from` window.
