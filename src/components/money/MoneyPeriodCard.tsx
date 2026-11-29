import { Link } from "@tanstack/react-router";
import { AlertTriangle, Plus } from "lucide-react";

import { formatCurrency } from "@/lib/expenses";
import { shortDate, type Period } from "@/lib/periods";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";

const pct = (part: number, whole: number) =>
  whole > 0 ? Math.min(100, Math.max(0, (part / whole) * 100)) : 0;

/** The current money period at a glance; independent of the dashboard's date filter. */
export function MoneyPeriodCard({
  period: p,
  onAdd,
}: {
  period: Period | null;
  onAdd: () => void;
}) {
  if (!p) {
    return (
      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-3 py-4">
          <p className="text-sm text-muted-foreground">No money period running</p>
          <Button size="sm" variant="outline" onClick={onAdd}>
            <Plus className="mr-1.5 h-4 w-4" /> Add money
          </Button>
        </CardContent>
      </Card>
    );
  }

  const amount = Number(p.income.amount);
  const timePct = pct(p.daysElapsed, p.daysTotal);
  const moneyPct = pct(p.spent, amount);
  const ahead = moneyPct > timePct;

  return (
    <Card>
      <CardContent className="space-y-3 pt-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <Link to="/money" className="text-sm font-semibold hover:underline">
            Money · {formatCurrency(amount)} · {shortDate(p.start)} – {shortDate(p.expectedEnd)}
          </Link>
          <span className="text-xs text-muted-foreground">
            Day {p.daysElapsed} of {p.daysTotal}
          </span>
        </div>

        <div className="grid grid-cols-[3.5rem_1fr_2.75rem] items-center gap-x-2 gap-y-1.5 text-xs">
          <span className="text-muted-foreground">Time</span>
          <Progress value={timePct} aria-label="Time passed" />
          <span className="text-right tabular-nums">{Math.round(timePct)}%</span>
          <span className="text-muted-foreground">Money</span>
          <Progress
            value={moneyPct}
            aria-label="Money spent"
            className={ahead ? "[&>div]:bg-destructive" : undefined}
          />
          <span className="text-right tabular-nums">{Math.round(moneyPct)}%</span>
        </div>
        {ahead && (
          <p className="flex items-center gap-1.5 text-xs text-destructive">
            <AlertTriangle className="h-3.5 w-3.5" /> Spending ahead of time
          </p>
        )}

        <p className="text-sm tabular-nums">
          {formatCurrency(p.spent)} spent · {formatCurrency(Math.max(p.left, 0))} left
        </p>
        {p.left <= 0 ? (
          <p className="text-sm font-medium text-destructive">
            Ran out {p.ranOutOn ? shortDate(p.ranOutOn) : ""}
            {p.left < 0 && ` · ${formatCurrency(-p.left)} over`}
          </p>
        ) : (
          <>
            <p className="text-sm tabular-nums">
              {formatCurrency(p.dailyAllowance)}/day to make it · you average{" "}
              {formatCurrency(p.avgDaily)}
            </p>
            {p.projectedRunOut ? (
              <p className="text-xs text-muted-foreground">
                At this pace you run out around {shortDate(p.projectedRunOut)}
              </p>
            ) : (
              p.spent > 0 && (
                <p className="text-xs text-muted-foreground">On track to last the full period</p>
              )
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
