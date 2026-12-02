import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { supabase } from "@/integrations/supabase/client";
import { localIsoDate, type Income } from "@/lib/expenses";
import { expectedEndFor, shortDate, type DurationPreset } from "@/lib/periods";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

type Duration = DurationPreset | "custom";

const DURATIONS: { id: Duration; label: string }[] = [
  { id: "week", label: "1 week" },
  { id: "2weeks", label: "2 weeks" },
  { id: "month", label: "1 month" },
  { id: "custom", label: "Custom" },
];

interface Props {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  /** Edit this payment; null adds a new one. */
  income: Income | null;
  /** Starting values when adding (e.g. a Revolut top-up from the review inbox). */
  prefill?: { amount: number; received_date: string };
  /** Called with the saved row after a successful add or update. */
  onSaved?: (income: Income) => void;
}

export function IncomeDialog({ open, onOpenChange, income, prefill, onSaved }: Props) {
  const [amount, setAmount] = useState("");
  const [received, setReceived] = useState(localIsoDate());
  const [duration, setDuration] = useState<Duration>("month");
  const [customEnd, setCustomEnd] = useState("");
  const qc = useQueryClient();

  // Reset only when the dialog opens or switches payment, so a background refetch
  // never wipes what's being typed.
  useEffect(() => {
    if (!open) return;
    if (income) {
      setAmount(String(income.amount));
      setReceived(income.received_date);
      // Show the saved end date as-is rather than guessing which preset made it.
      setDuration("custom");
      setCustomEnd(income.expected_end_date);
    } else {
      setAmount(prefill ? String(prefill.amount) : "");
      setReceived(prefill?.received_date ?? localIsoDate());
      setDuration("month");
      setCustomEnd("");
    }
    // prefill is read only when the dialog opens, like income.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, income]);

  const end =
    duration === "custom" ? customEnd : received ? expectedEndFor(received, duration) : "";

  const amountNum = Number(amount);
  const amountError =
    amount !== "" && (Number.isNaN(amountNum) || amountNum <= 0)
      ? "Enter an amount above 0."
      : null;
  const endError =
    received && end && end < received
      ? "The end date must be on or after the received date."
      : null;
  const valid = amount !== "" && !amountError && !!received && !!end && !endError;

  const mutation = useMutation({
    mutationFn: async () => {
      const payload = { amount: amountNum, received_date: received, expected_end_date: end };
      if (income) {
        const { data, error } = await supabase
          .from("incomes")
          .update(payload)
          .eq("id", income.id)
          .select()
          .single();
        if (error) throw error;
        return data;
      }
      const { data, error } = await supabase
        .from("incomes")
        .insert(payload as never)
        .select()
        .single();
      if (error) throw error;
      return data;
    },
    onSuccess: (saved) => {
      onSaved?.(saved);
      toast.success(income ? "Money updated" : "Money added");
      qc.invalidateQueries({ queryKey: ["incomes"] });
      onOpenChange(false);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{income ? "Edit money" : "Add money"}</DialogTitle>
          <DialogDescription>
            How much came in and how long you expect it to last.
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) mutation.mutate();
          }}
          className="space-y-4"
        >
          <div className="space-y-2">
            <Label htmlFor="income-amount">Amount</Label>
            <Input
              id="income-amount"
              type="number"
              inputMode="decimal"
              step="0.01"
              min="0"
              placeholder="0.00"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              autoFocus
            />
            {amountError && <p className="text-xs text-destructive">{amountError}</p>}
          </div>

          <div className="space-y-2">
            <Label htmlFor="income-received">Received</Label>
            <Input
              id="income-received"
              type="date"
              value={received}
              onChange={(e) => setReceived(e.target.value)}
            />
          </div>

          <div className="space-y-2">
            <Label>Should last</Label>
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              className="flex-wrap justify-start"
              value={duration}
              onValueChange={(v) => {
                if (!v) return; // keep one option selected
                if (v === "custom" && !customEnd) setCustomEnd(end);
                setDuration(v as Duration);
              }}
            >
              {DURATIONS.map((d) => (
                <ToggleGroupItem key={d.id} value={d.id}>
                  {d.label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            {duration === "custom" ? (
              <Input
                aria-label="Expected end date"
                type="date"
                min={received}
                value={customEnd}
                onChange={(e) => setCustomEnd(e.target.value)}
              />
            ) : (
              end && <p className="text-xs text-muted-foreground">Until {shortDate(end)}</p>
            )}
            {endError && <p className="text-xs text-destructive">{endError}</p>}
          </div>

          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!valid || mutation.isPending}>
              {mutation.isPending ? "Saving..." : income ? "Update" : "Add money"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
