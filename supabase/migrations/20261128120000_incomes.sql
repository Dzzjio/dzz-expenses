-- Money received, each with the date the user expects it to last until.
-- Periods and their results are computed client-side (src/lib/periods.ts).
CREATE TABLE public.incomes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  amount numeric NOT NULL CHECK (amount > 0),
  received_date date NOT NULL DEFAULT CURRENT_DATE,
  expected_end_date date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT incomes_end_after_received CHECK (expected_end_date >= received_date)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.incomes TO authenticated;
GRANT ALL ON public.incomes TO service_role;

ALTER TABLE public.incomes ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users manage own incomes" ON public.incomes
  FOR ALL TO authenticated
  USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

CREATE TRIGGER set_user_id_incomes
  BEFORE INSERT ON public.incomes
  FOR EACH ROW EXECUTE FUNCTION public.set_user_id_from_auth();

CREATE INDEX incomes_user_received_idx ON public.incomes(user_id, received_date);
