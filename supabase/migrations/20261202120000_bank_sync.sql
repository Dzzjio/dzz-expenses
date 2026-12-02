-- Revolut sync (via Enable Banking): connection, review inbox, category memory.
-- Spec: docs/superpowers/specs/2026-12-02-revolut-sync-design.md
-- Apply in the Supabase SQL Editor (never `supabase db push` in this project).

-- One bank connection per user. Only the bank-sync Edge Function (service role) writes it.
CREATE TABLE public.bank_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
  session_id text NOT NULL,
  accounts jsonb NOT NULL DEFAULT '[]'::jsonb,
  valid_until timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'error')),
  last_synced_at timestamptz,
  last_error text,
  sync_from date NOT NULL DEFAULT CURRENT_DATE,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- The browser may read the status columns, never session_id or accounts.
GRANT SELECT (id, user_id, status, valid_until, last_synced_at, last_error, sync_from, created_at)
  ON public.bank_connections TO authenticated;
GRANT ALL ON public.bank_connections TO service_role;

ALTER TABLE public.bank_connections ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users read own bank connection" ON public.bank_connections
  FOR SELECT TO authenticated USING (auth.uid() = user_id);

-- The review inbox: one row per bank transaction worth showing.
CREATE TABLE public.bank_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  connection_id uuid REFERENCES public.bank_connections(id) ON DELETE SET NULL,
  external_id text NOT NULL,
  paid_on date NOT NULL,
  amount numeric NOT NULL CHECK (amount >= 0),
  original_amount numeric NOT NULL,
  original_currency text NOT NULL,
  rate numeric NOT NULL,
  direction text NOT NULL CHECK (direction IN ('out', 'in')),
  counterparty text NOT NULL,
  kind text NOT NULL,
  bank_status text NOT NULL CHECK (bank_status IN ('BOOK', 'PDNG')),
  raw jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'ignored')),
  expense_id uuid REFERENCES public.expenses(id) ON DELETE SET NULL,
  income_id uuid REFERENCES public.incomes(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bank_transactions_user_external_key UNIQUE (user_id, external_id)
);

GRANT SELECT ON public.bank_transactions TO authenticated;
GRANT UPDATE (status, expense_id, income_id) ON public.bank_transactions TO authenticated;
GRANT ALL ON public.bank_transactions TO service_role;

ALTER TABLE public.bank_transactions ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users read own bank transactions" ON public.bank_transactions
  FOR SELECT TO authenticated USING (auth.uid() = user_id);
CREATE POLICY "Users review own bank transactions" ON public.bank_transactions
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

CREATE INDEX bank_transactions_inbox_idx ON public.bank_transactions(user_id, status, paid_on);

-- Category memory: the category last chosen for each shop.
CREATE TABLE public.merchant_categories (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  merchant_key text NOT NULL,
  category_id uuid NOT NULL REFERENCES public.categories(id) ON DELETE CASCADE,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, merchant_key)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.merchant_categories TO authenticated;
GRANT ALL ON public.merchant_categories TO service_role;

ALTER TABLE public.merchant_categories ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users manage own merchant categories" ON public.merchant_categories
  FOR ALL TO authenticated
  USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

CREATE TRIGGER set_user_id_merchant_categories
  BEFORE INSERT ON public.merchant_categories
  FOR EACH ROW EXECUTE FUNCTION public.set_user_id_from_auth();

-- Accept one or more inbox rows as expenses, all or nothing.
-- p_items: [{ "tx_id": uuid, "category_id": uuid, "merchant_key": text, "description": text }]
CREATE OR REPLACE FUNCTION public.accept_bank_transactions(p_items jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  item record;
  tx public.bank_transactions%ROWTYPE;
  new_expense_id uuid;
  accepted integer := 0;
BEGIN
  FOR item IN
    SELECT * FROM jsonb_to_recordset(p_items)
      AS x(tx_id uuid, category_id uuid, merchant_key text, description text)
  LOOP
    SELECT * INTO tx FROM public.bank_transactions
      WHERE id = item.tx_id AND user_id = auth.uid()
        AND status = 'pending' AND direction = 'out'
      FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Payment % is not waiting for review', item.tx_id;
    END IF;

    INSERT INTO public.expenses (amount, category_id, expense_date, description)
      VALUES (tx.amount, item.category_id, tx.paid_on, item.description)
      RETURNING id INTO new_expense_id;

    UPDATE public.bank_transactions
      SET status = 'accepted', expense_id = new_expense_id
      WHERE id = tx.id;

    IF coalesce(item.merchant_key, '') <> '' THEN
      INSERT INTO public.merchant_categories (user_id, merchant_key, category_id, updated_at)
        VALUES (auth.uid(), item.merchant_key, item.category_id, now())
        ON CONFLICT (user_id, merchant_key)
        DO UPDATE SET category_id = EXCLUDED.category_id, updated_at = now();
    END IF;

    accepted := accepted + 1;
  END LOOP;
  RETURN accepted;
END;
$$;

REVOKE ALL ON FUNCTION public.accept_bank_transactions(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.accept_bank_transactions(jsonb) TO authenticated;
