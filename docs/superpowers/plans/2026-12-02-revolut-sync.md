# Revolut Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Revolut payments are fetched automatically through Enable Banking, converted to €, and
wait in a review inbox (`/review`) until the user accepts them as expenses or as money.

**Architecture:**
- One Supabase Edge Function, `bank-sync` (Deno), talks to Enable Banking and Frankfurter and
  writes inbox rows. pg_cron calls it every 6 hours, and the app calls it for Connect, Sync now
  and Disconnect.
- Pure logic lives in two dependency-free modules so `bun test` covers it:
  - `supabase/functions/_shared/bank-rules.ts`: server side, mapping and skip rules.
  - `src/lib/bank.ts`: client side, category guess, duplicates and descriptions.
- Accepting is one Postgres function, so an expense, its inbox row and the category memory change
  together.

**Tech Stack:** TanStack Start/Router, React Query, Supabase (Postgres + RLS, Edge Functions,
pg_cron/pg_net), shadcn/ui, bun test, WebCrypto (RS256 JWT).

**Spec:** `docs/superpowers/specs/2026-12-02-revolut-sync-design.md`

## Global Constraints

- **Git:** never run `git commit` or `git push`. Every "Commit" step means giving the user the
  commands to paste.
- **Database:**
  - Never run `supabase db push`. SQL goes to the user, who pastes it into the Supabase SQL Editor
    for project `uuioebvufgkeyigapeqf`.
  - Read-only CLI is fine (`supabase inspect db … --linked`, `supabase migration list`).
- **Secrets:**
  - The Enable Banking private key and `CRON_SECRET` exist only as Supabase function secrets, set
    by the user.
  - They never go in the repo, the chat or the client bundle.
  - The key file stays at `~/keys/enablebanking-2a897d52-9dde-4a14-b094-b31e2f232b58.pem`.
- **Enable Banking:**
  - API `https://api.enablebanking.com`, app ID `2a897d52-9dde-4a14-b094-b31e2f232b58`.
  - ASPSP `{ name: "Revolut", country: "LT" }`, `psu_type: "personal"`.
  - Consent `valid_until` = now + the ASPSP's `maximum_consent_validity` − 1 hour (180 days for
    Revolut).
  - JWT: RS256, `kid` = app ID, `iss: "enablebanking.com"`, `aud: "api.enablebanking.com"`,
    lifetime ≤ 3600 s.
- **Rates:** `GET https://api.frankfurter.dev/v1/{YYYY-MM-DD}?base={CUR}&symbols=EUR` →
  `rates.EUR`.
- **Money:**
  - € amounts are rounded to cents: `Math.round(x * 100) / 100` on the product.
  - The UI formats € with `formatCurrency`.
  - Dates are `YYYY-MM-DD`, and the client's "today" is `localIsoDate()`.
- **Pure modules** (`bank-rules.ts`, `eb-jwt.ts`, `src/lib/bank.ts`) import nothing from Supabase,
  Deno or React.
- **Hosting:** the live site is `https://dzz-expenses.vercel.app`. The OAuth return page is
  `/review` on the live site and on `http://localhost:8080`.

## Review Focus

1. **Sync now pressed while the cron run is in flight.** No inbox row may appear twice. The unique
   key plus insert-ignore covers it, and Task 6 step 4 presses Sync now twice.
2. **Rate service down, or a currency Frankfurter lacks.** The row must not be stored with a wrong
   or empty € amount. Task 1 has the test `toInboxRow returns null without a rate`.
3. **Consent expired.** The page must show "Reconnect Revolut", not a generic error. Task 6 step 5
   forces `valid_until` into the past.
4. **A remembered category gets deleted.** The guess becomes "no category" rather than an invalid
   ID. Task 2 has the test `guessCategory ignores deleted categories`.
5. **Accept all, with one row failing.** Nothing is half-saved, because the RPC runs in one
   transaction. Task 3 step 3 tests this in the SQL Editor.

---

### Task 1: Server rules and JWT signing (pure)

**Files:**
- Create: `supabase/functions/_shared/bank-rules.ts`
- Create: `supabase/functions/_shared/eb-jwt.ts`
- Test: `tests/bank-rules.test.ts`, `tests/eb-jwt.test.ts`

**Interfaces:**
- Produces, in `bank-rules.ts`:
  - `type EbTransaction`: the subset of fields the spike saw. `entry_reference`, `status`
    (`"BOOK"|"PDNG"`), `booking_date`, `credit_debit_indicator` (`"DBIT"|"CRDT"`),
    `transaction_amount {amount: string, currency: string}`, `creditor?.name`, `debtor?.name`,
    `remittance_information?: string[]`, `bank_transaction_code?.code`.
  - `type InboxInsert`: `{ external_id, paid_on, amount, original_amount, original_currency,
    rate, direction: "out"|"in", counterparty, kind, bank_status: "BOOK"|"PDNG", raw }`.
  - `const IMPORT_PENDING: boolean = false`. Task 6 sets it after the pending check.
  - `classify(t: EbTransaction): "expense" | "money" | null`, following the spec's table.
  - `toInboxRow(t: EbTransaction, rate: number | null, opts?: { importPending?: boolean }): InboxInsert | null`.
    Pass rate = 1 for EUR. A null rate on a non-EUR row returns null, so the row waits.
  - `syncDateFrom(syncFrom: string, latestPaidOn: string | null): string`: the later of
    `syncFrom` and `latestPaidOn − 3 days`.
- Produces, in `eb-jwt.ts`:
  - `signEbJwt(appId: string, pkcs8Pem: string, nowSec: number): Promise<string>`, using
    `crypto.subtle` (RSASSA-PKCS1-v1_5, SHA-256), which works in Deno and Bun.

- [ ] **Step 1: Write the failing tests.** Fixtures are trimmed copies of spike rows.
  - `CARD_PAYMENT DBIT 243.22 CZK "Wolt"`, rate `0.041056` → `{direction:"out", amount: 9.99,
    original_amount: 243.22, original_currency:"CZK", counterparty:"Wolt", kind:"CARD_PAYMENT",
    paid_on:"2026-12-01", external_id: <entry_reference>}`
  - `TRANSFER DBIT 200 CZK`, creditor "adam siblani" → `classify` is `"expense"`, and the
    counterparty is "adam siblani".
  - `TOPUP CRDT 1278.42 EUR`, remittance `["Apple Pay Top-Up by *8804"]`, rate 1 →
    `{direction:"in", amount:1278.42, counterparty:"Top-up (Apple Pay *8804)"}`.
  - `TOPUP CRDT 950 CZK "From investment account"` → `null`.
  - `EXCHANGE` (either direction) → `null`. `CARD_REFUND CRDT` → `null`.
  - Unknown code `FOO DBIT` → `"expense"`. Unknown `FOO CRDT` → `null`.
  - `toInboxRow returns null without a rate`: CZK row with rate `null` → `null`.
  - A `PDNG` row → `null` by default, and a row with `bank_status:"PDNG"` when
    `{importPending:true}`.
  - Counterparty fallback: no `creditor.name` → `remittance_information[0]`, else `"Unknown"`.
  - `syncDateFrom("2026-12-02", null)` = `"2026-12-02"`.
    `syncDateFrom("2026-12-02", "2026-12-10")` = `"2026-12-07"`.
    `syncDateFrom("2026-12-02", "2026-12-03")` = `"2026-12-02"`.
  - `eb-jwt`: generate an RSA keypair in the test (`node:crypto` `generateKeyPairSync`, export
    pkcs8 PEM). The signed token has 3 parts. The header is `{typ:"JWT",alg:"RS256",kid:appId}`,
    the payload is `{iss, aud, iat: now, exp: now+3600}`, and the signature verifies with the
    public key (`crypto.verify("RSA-SHA256", …)`).
- [ ] **Step 2:** `bun test tests/bank-rules.test.ts tests/eb-jwt.test.ts`. Expected: FAIL
  (modules not found).
- [ ] **Step 3:** Implement both modules. Money top-up counterparty: `Top-up (Apple Pay *NNNN)`
  is parsed from the remittance. If it doesn't match, use `"Top-up"`.
- [ ] **Step 4:** `bun test`. Expected: all pass, including the 13 period tests.
- [ ] **Step 5: Commit:** `feat: add bank transaction rules and Enable Banking JWT signing`.

### Task 2: Client inbox logic (pure)

**Files:**
- Create: `src/lib/bank.ts`
- Test: `tests/bank.test.ts`

**Interfaces:**
- Produces:
  - `merchantKey(name: string): string`
  - `guessCategory(counterparty: string, memory: Map<string, string>, categoryIds: Set<string>): string | null`
  - `findDuplicate(row: {amount: number; paid_on: string}, expenses: {id: string; amount: number; expense_date: string}[], linkedExpenseIds: Set<string>): {id: string; amount: number; expense_date: string} | null`
    returns the closest by amount within ±1 day and within `max(3% of row.amount, 0.30)`.
  - `expenseDescription(row: {counterparty: string; original_amount: number; original_currency: string}): string`
  - `currencyLabel(code: string): string`, where `CZK` → `"Kč"` and anything else → the code.

- [ ] **Step 1: Write the failing tests:**
  - `merchantKey`:
    - "Billa 168" → "billa"
    - "Nyx\*cccoffeesro" → "cccoffeesro"
    - "Coca-Cola 1802696015" → "coca-cola"
    - "Albert Vam Dekuje" → "albert vam dekuje"
    - "  Ntk " → "ntk"
    - "Kebab-Tacos Dejvicka" and "Kebab-tacos Dejvicka" give the same key
  - `guessCategory`:
    - Memory `{billa: "c1"}` and ids `{c1}` → "Billa 168" gives "c1".
    - An unknown shop gives `null`.
    - `guessCategory ignores deleted categories`: memory points to "c9", which isn't in the ids →
      `null`.
  - `findDuplicate`:
    - 9.99 vs an expense of 10.00 on the same day → match.
    - 9.99 vs 10.40 → `null` (the €0.41 gap is more than €0.30 and more than 3%).
    - 50.00 vs 51.40 → match (3% is €1.50).
    - ±1 day matches, 2 days → `null`.
    - An expense already in `linkedExpenseIds` → `null`.
    - With two candidates (10.10 and 10.00 for 9.99), the closer one, 10.00, wins.
  - `expenseDescription`: CZK 243.22 "Wolt" → `"Wolt (243.22 Kč)"`. EUR 12 "Spotify" →
    `"Spotify"`.
- [ ] **Step 2:** `bun test tests/bank.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement `merchantKey`: lowercase, trim, drop a leading `^[a-z]{2,5}\*`, drop
  trailing ` \d+`, then collapse whitespace.
- [ ] **Step 4:** `bun test`. Expected: all pass.
- [ ] **Step 5: Commit:** `feat: add review inbox helpers`.

### Task 3: Database: tables, accept function, types, data access

**Files:**
- Create: `supabase/migrations/20261202120000_bank_sync.sql`
- Modify: `src/integrations/supabase/types.ts` (three tables, plus `accept_bank_transactions`
  under `Functions`)
- Create: `src/lib/bank-data.ts`

**Interfaces:**
- Produces, as tables (the spec's Data section, plus these):
  - `bank_connections`: `unique(user_id)`. `status` checked in
    (`active`, `expired`, `error`).
  - `bank_transactions`:
    - `bank_status text not null` (`BOOK`/`PDNG`)
    - `status` checked in (`pending`, `accepted`, `ignored`), default `pending`
    - `direction` checked in (`out`, `in`)
    - `unique(user_id, external_id)`
    - index `(user_id, status, paid_on)`
  - `merchant_categories`.
- Produces, as RLS and grants:
  - `bank_connections`: authenticated users get `SELECT (id, status, valid_until, last_synced_at,
    last_error, sync_from, created_at)` only, never `session_id` or `accounts`, and no writes.
  - `bank_transactions`: authenticated users get `SELECT` and `UPDATE (status, expense_id,
    income_id)` on their own rows. Inserts come from the service role.
  - `merchant_categories`: full own-row access.
  - `service_role` gets everything.
- Produces the function `accept_bank_transactions(p_items jsonb) returns integer`:
  - `SECURITY INVOKER`. Items are `[{tx_id, category_id, merchant_key, description}]`.
  - For each item it inserts an expense `{amount, category_id, expense_date: paid_on,
    description}` and sets the row to `accepted` with `expense_id`. It upserts
    `merchant_categories(user_id, merchant_key) → category_id`.
  - It raises if a row isn't `pending`, `out`, and owned by the user. It returns the count, and
    one call runs as one transaction.
  - `description` is built by the client with `expenseDescription`.
- Produces, in `bank-data.ts`:
  - `type BankTx`, `type BankConnection`
  - `fetchPendingBankTxs(): Promise<BankTx[]>`, pending rows ordered by `paid_on` then
    `created_at`
  - `fetchLinkedExpenseIds(): Promise<Set<string>>`
  - `fetchBankConnection(): Promise<BankConnection | null>`
  - `fetchMerchantMemory(): Promise<Map<string, string>>`
  - `invokeBankSync(body: {action: "connect"; redirect_url: string} | {action: "finish"; code: string} | {action: "sync"} | {action: "disconnect"}): Promise<any>`,
    which throws with the function's `error` message.
  - Query keys: `["bank-txs", uid]`, `["bank-linked", uid]`, `["bank-connection", uid]`,
    `["merchant-memory", uid]`.

- [ ] **Step 1:** Write the migration, following `20261128120000_incomes.sql`.
- [ ] **Step 2:** The user pastes it into the SQL Editor. Then run
  `supabase inspect db table-stats --linked`. Expected: `bank_connections`, `bank_transactions`
  and `merchant_categories` listed.
- [ ] **Step 3:** In the SQL Editor, the user checks atomicity. Calling
  `select accept_bank_transactions('[{"tx_id":"00000000-0000-0000-0000-000000000000","category_id":"…","merchant_key":"x","description":"x"}]')`
  raises, and the `expenses` count is unchanged.
- [ ] **Step 4:** Update `types.ts` and write `bank-data.ts`. Then `bunx tsc --noEmit`. Expected:
  only the known `__root.tsx(106,3)` error. Also run `bun run lint`.
- [ ] **Step 5: Commit:** `feat: add bank sync tables and accept function`.

### Task 4: Edge Function `bank-sync`

**Files:**
- Create: `supabase/functions/bank-sync/index.ts`
- Modify: `supabase/config.toml`: add `[functions.bank-sync]` with `verify_jwt = false`. The
  function authenticates by itself.

**Interfaces:**
- Consumes: Task 1 (`toInboxRow`, `syncDateFrom`, `IMPORT_PENDING`, `signEbJwt`) and Task 3's
  tables.
- Produces `POST /functions/v1/bank-sync` with a JSON body `{action}` and JSON responses
  `{ok: true, ...}` or `{error: string}` (status 400/401/502):
  - **Auth:**
    - A `x-cron-secret` equal to `CRON_SECRET` with `action:"sync"` syncs every connection with
      `status != 'expired'`.
    - Otherwise a `Authorization: Bearer <user JWT>` is required, checked with
      `auth.getUser()`, and the call acts for that user only.
  - `connect {redirect_url}` → `{ok, url}`. This is `POST /auth` with `state` = a random UUID.
  - `finish {code}`:
    - `POST /sessions`, then upsert `bank_connections` (`session_id`, `accounts` = uids,
      `valid_until`, `status:'active'`, `sync_from` = the existing value or today).
    - Then it runs the sync for that user. Returns `{ok, inserted}`.
  - `sync` → `{ok, inserted}`:
    - If `valid_until < now`, the status becomes `expired`.
    - Per account: `GET /accounts/{uid}/transactions?date_from=…`, following `continuation_key`.
    - Rates are fetched once per (currency, date) per run.
    - New rows are inserted with `onConflict: "user_id,external_id", ignoreDuplicates: true`.
      When `IMPORT_PENDING`, existing rows that are still inbox `pending` with
      `bank_status='PDNG'` get their `bank_status`, `amount`, `original_amount`, `rate` and
      `paid_on` refreshed.
    - On success: `status:'active'`, `last_synced_at:now`, `last_error:null`.
    - An Enable Banking 401/403, or an error body that mentions the session, sets `expired`.
      Anything else sets `error` with the message.
  - `disconnect` → `DELETE /sessions/{id}` (ignore a 404), then delete the connection row.
  - Secrets read: `ENABLEBANKING_APP_ID`, `ENABLEBANKING_PRIVATE_KEY`, `CRON_SECRET`, plus the
    built-in `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` and `SUPABASE_ANON_KEY`.
  - CORS: allow `*` with `authorization, x-client-info, apikey, content-type`, and answer
    `OPTIONS`.

- [ ] **Step 1:** Write the function. Imports come from `../_shared/` and
  `jsr:@supabase/supabase-js@2`.
- [ ] **Step 2: Secrets (the user runs this; the key never passes through chat):**
  ```bash
  supabase secrets set --project-ref uuioebvufgkeyigapeqf \
    ENABLEBANKING_APP_ID=2a897d52-9dde-4a14-b094-b31e2f232b58 \
    ENABLEBANKING_PRIVATE_KEY="$(cat ~/keys/enablebanking-2a897d52-9dde-4a14-b094-b31e2f232b58.pem)" \
    CRON_SECRET="$(openssl rand -hex 24 | tee ~/keys/cron-secret.txt)"
  ```
- [ ] **Step 3:** Deploy with `supabase functions deploy bank-sync --project-ref uuioebvufgkeyigapeqf`
  (ask the user first, because it publishes to their project). Expected: "Deployed Functions".
- [ ] **Step 4: Smoke test.**
  `curl -s -X POST https://uuioebvufgkeyigapeqf.supabase.co/functions/v1/bank-sync -H "x-cron-secret: $(cat ~/keys/cron-secret.txt)" -H 'content-type: application/json' -d '{"action":"sync"}'`
  Expected: `{"ok":true,"inserted":0}`, since no connections exist yet. Without the header:
  `{"error":…}` with status 401.
- [ ] **Step 5: Commit:** `feat: add bank-sync edge function`.

### Task 5: Review page, home card, Add as money

**Files:**
- Create: `src/routes/review.tsx`, `src/components/bank/ReviewCard.tsx`
- Modify: `src/components/money/IncomeDialog.tsx`, `src/routes/index.tsx` (card under the money
  card at about line 486)

**Interfaces:**
- Consumes: Task 2 helpers and Task 3 `bank-data.ts`.
- Produces:
  - `IncomeDialog` gains optional `prefill?: {amount: number; received_date: string}` (used only
    when `income` is null) and `onSaved?: (income: Income) => void`. The insert becomes
    `.insert(...).select().single()` so the new row reaches `onSaved`.
  - `ReviewCard({count, connection})`. It renders nothing when there's no connection and
    `count` is 0. Otherwise it shows `"{count} payments to review →"` (link to `/review`) and
    `"synced {relative time}"`. If `connection.status==='expired'`, it shows a "Reconnect
    Revolut" link to `/review` instead.

`/review` behavior (spec, UI section):
- **Header:** Back, "Review", **Sync now** (spinner while running; toast "Synced · N new" or the
  error), and the status line "Revolut · synced 2h ago".
- **States:**
  - No connection: the copy "Connect Revolut to pull your payments in automatically. Read-only."
    and a **Connect Revolut** button.
  - Expired: a **Reconnect Revolut** banner.
  - `error`: show `last_error` and the last good sync time.
  - A **Disconnect** button (with an AlertDialog) in the footer.
- **Connect flow:**
  - `invokeBankSync({action:"connect", redirect_url: location.origin + "/review"})`, then
    `location.href = url`.
  - On return with `?code`, call `finish` once (guard against StrictMode double effects with a
    ref), invalidate the bank queries, and `navigate({to:"/review", replace:true})`.
- **Rows:**
  - Oldest first: date, counterparty, `"{original} {currencyLabel} → {formatCurrency(amount)}"`,
    or only the € amount when the original is EUR.
  - A category `Select` preset from `guessCategory`, with ✓ (disabled without a category) and ✕.
  - Duplicate row: "⚠ Already logged? {€} {category}, {date}" with **Same one** (update the row
    to `{status:'ignored', expense_id}`) and **Add anyway**.
  - Incoming row: **Add as money…** opens `IncomeDialog` with the prefill. `onSaved` updates the
    row to `{status:'accepted', income_id}`.
  - ✕ sets `ignored` with the toast "Ignored" and an **Undo** action, which sets it back to
    `pending`.
- **Accept all ({n}):** one `accept_bank_transactions` call for the outgoing rows that have a
  category and no duplicate flag.
- After ✓, Accept all or Same one, invalidate `bank-txs`, `bank-linked`, `merchant-memory` and
  `expenses`. Add as money also invalidates `incomes`.

- [ ] **Step 1:** Build the IncomeDialog changes, then check that `/money` still adds and edits
  (browser).
- [ ] **Step 2:** Build `/review` and `ReviewCard`, and wire the card into `index.tsx`.
- [ ] **Step 3:** Run `bun test`, `bunx tsc --noEmit` (only the known error) and
  `bun run lint`. Expected: clean.
- [ ] **Step 4: Commit:** `feat: add review inbox page and home card`.

### Task 6: Schedule, pending decision, end-to-end

**Files:**
- Modify: `supabase/functions/_shared/bank-rules.ts` (`IMPORT_PENDING`), and the spec's "Pending
  vs booked" bullet
- Create: `supabase/migrations/20261202130000_bank_sync_cron.sql` (with the secret as a
  placeholder `<CRON_SECRET>`, never the real value)

- [ ] **Step 1: Pending check (Dec 3 or later).** Re-run the spike `list`, then compare
  `pending-before.txt` against the new `eb-raw.json`. If all 4 references now appear as `BOOK`,
  set `IMPORT_PENDING = true` and flip the "PDNG → null by default" test to match. If not, keep
  `false`. Either way, record the result in the spec, run `bun test`, and redeploy.
- [ ] **Step 2: Cron.** In the SQL Editor, the user enables `pg_cron` and `pg_net` and runs the
  migration with the real secret pasted in:
  `cron.schedule('bank-sync', '0 */6 * * *', $$ select net.http_post(url := 'https://uuioebvufgkeyigapeqf.supabase.co/functions/v1/bank-sync', headers := jsonb_build_object('Content-Type','application/json','x-cron-secret','<CRON_SECRET>'), body := '{"action":"sync"}'::jsonb) $$)`.
  Expected: `select * from cron.job` lists `bank-sync`.
- [ ] **Step 3: Connect for real.** The user adds `http://localhost:8080/review` to the Enable
  Banking app's redirect URLs. Run `bun run dev`, open `/review`, Connect Revolut, and approve.
  Expected: it lands back on `/review` with the connection active.
  - For testing only, the user runs `update bank_connections set sync_from = current_date - 3`,
    then presses Sync now. Expected: the last 3 days of card payments, in € with Kč shown.
    Payments already logged by hand show "Already logged?".
- [ ] **Step 4: Behaviors.**
  - Sync now twice gives no duplicate rows.
  - ✓ on one row adds the expense (check the home list, and the money card's spent figure goes
    up).
  - ✕ then Undo works.
  - Same one links the row.
  - The next ✓ on the same shop comes preselected.
  - Accept all clears the eligible rows.
  - Add as money opens prefilled, if a top-up is in range.
- [ ] **Step 5: Expiry.** `update bank_connections set valid_until = now() - interval '1 day'`,
  then Sync now. Expected: the Reconnect banner on `/review` and on the home card. Reconnect
  restores `active`.
- [ ] **Step 6:** Delete the spike files: the scratchpad `eb-raw*.json` files and
  `~/keys/eb-spike-session.json`. Then **commit:** `feat: schedule bank sync and finalize pending
  handling`.
