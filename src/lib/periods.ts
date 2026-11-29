/**
 * Money periods: each payment received runs from its received date until its
 * expected end date, or the day before the next payment arrives, whichever is
 * first. Every expense dated inside that window counts against it. Leftovers
 * are never carried into the next period.
 *
 * Pure functions only — the home card and the /money history both read from
 * here so their numbers always agree.
 */
import { formatCurrency } from "./utils";

/** Same shape as `Tables<"incomes">`. */
export type IncomeRow = {
  id: string;
  user_id: string;
  amount: number;
  received_date: string;
  expected_end_date: string;
  created_at: string;
};

export type PeriodStatus = "active" | "upcoming" | "ended";
export type PeriodOutcome = "lasted" | "ran-out" | "cut-short";

export interface Period {
  income: IncomeRow;
  /** = received_date */
  start: string;
  /** = expected_end_date */
  expectedEnd: string;
  /** Actual window end: min(expectedEnd, next start − 1 day). May be before `start` (empty window). */
  end: string;
  /** The next payment arrived before expectedEnd. */
  cutShort: boolean;
  status: PeriodStatus;
  spent: number;
  /** amount − spent; negative means overspent. */
  left: number;
  /** First date cumulative spend reached the amount. */
  ranOutOn: string | null;
  /** start..expectedEnd inclusive */
  daysTotal: number;
  /** start..min(today, end) inclusive; 0 if upcoming or empty */
  daysElapsed: number;
  avgDaily: number;
  /** Active only: today..end inclusive */
  daysRemaining: number;
  /** Active only: what can be spent per remaining day to make it */
  dailyAllowance: number;
  /** Active only: when the money runs out at the current pace; null if it lasts to `end` */
  projectedRunOut: string | null;
  /** Ended only */
  outcome: PeriodOutcome | null;
}

const DAY_MS = 86_400_000;

function toUtcMs(iso: string) {
  const [y, m, d] = iso.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

export function addDays(iso: string, n: number): string {
  return new Date(toUtcMs(iso) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Days from `from` to `to`, counting both ends; 0 when `to` is before `from`. */
export function daysInclusive(from: string, to: string): number {
  return Math.max(0, Math.round((toUtcMs(to) - toUtcMs(from)) / DAY_MS) + 1);
}

const minIso = (a: string, b: string) => (a < b ? a : b);
const toCents = (n: number | string) => Math.round(Number(n) * 100);

export type DurationPreset = "week" | "2weeks" | "month";

/**
 * Last day covered by a quick duration starting on `received`, inclusive.
 * A month ends the day before the same date next month; when next month is too
 * short for that date (Jan 31 → no Feb 31), it ends on next month's last day.
 */
export function expectedEndFor(received: string, preset: DurationPreset): string {
  if (preset === "week") return addDays(received, 6);
  if (preset === "2weeks") return addDays(received, 13);
  const [y, m, d] = received.split("-").map(Number);
  const daysInNextMonth = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  if (d > daysInNextMonth) {
    return new Date(Date.UTC(y, m, daysInNextMonth)).toISOString().slice(0, 10);
  }
  return addDays(new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10), -1);
}

export function buildPeriods(
  incomes: IncomeRow[],
  expenses: { amount: number; expense_date: string }[],
  today: string,
): Period[] {
  const sorted = [...incomes].sort(
    (a, b) =>
      a.received_date.localeCompare(b.received_date) || a.created_at.localeCompare(b.created_at),
  );
  const byDate = [...expenses].sort((a, b) => a.expense_date.localeCompare(b.expense_date));

  const periods = sorted.map((income, i): Period => {
    const start = income.received_date;
    const expectedEnd = income.expected_end_date;
    const next = sorted[i + 1];
    const end = next ? minIso(expectedEnd, addDays(next.received_date, -1)) : expectedEnd;
    const cutShort = end < expectedEnd;
    // Sum in whole cents so decimals don't drift (10.10 + 20.20 must equal 30.30).
    const amountCents = toCents(income.amount);

    let spentCents = 0;
    let ranOutOn: string | null = null;
    for (const e of byDate) {
      if (e.expense_date < start || e.expense_date > end) continue;
      spentCents += toCents(e.amount);
      if (ranOutOn === null && spentCents >= amountCents) ranOutOn = e.expense_date;
    }
    const spent = spentCents / 100;
    const left = (amountCents - spentCents) / 100;

    const status: PeriodStatus = start > today ? "upcoming" : today <= end ? "active" : "ended";
    const daysElapsed = status === "upcoming" ? 0 : daysInclusive(start, minIso(today, end));
    const avgDaily = daysElapsed > 0 ? spent / daysElapsed : 0;

    const active = status === "active";
    const daysRemaining = active ? daysInclusive(today, end) : 0;
    const dailyAllowance = active && daysRemaining > 0 ? Math.max(left, 0) / daysRemaining : 0;
    const runOut =
      active && left > 0 && avgDaily > 0 ? addDays(today, Math.floor(left / avgDaily)) : null;
    // Lasting past the end isn't running out: null means on track.
    const projectedRunOut = runOut && runOut <= end ? runOut : null;

    const outcome: PeriodOutcome | null =
      status !== "ended" ? null : ranOutOn ? "ran-out" : cutShort ? "cut-short" : "lasted";

    return {
      income,
      start,
      expectedEnd,
      end,
      cutShort,
      status,
      spent,
      left,
      ranOutOn,
      daysTotal: daysInclusive(start, expectedEnd),
      daysElapsed,
      avgDaily,
      daysRemaining,
      dailyAllowance,
      projectedRunOut,
      outcome,
    };
  });

  return periods.reverse();
}

export function activePeriod(periods: Period[]): Period | null {
  return periods.find((p) => p.status === "active") ?? null;
}

/** "Dec 22" in the viewer's locale. */
export function shortDate(iso: string): string {
  return new Date(toUtcMs(iso)).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

/** One-line result for an ended period; "" otherwise. */
export function periodVerdict(p: Period): string {
  switch (p.outcome) {
    case "lasted":
      return `Lasted the full ${p.daysTotal} days · ${formatCurrency(p.left)} left`;
    case "ran-out": {
      const ranOut = p.ranOutOn as string;
      const early = daysInclusive(ranOut, p.expectedEnd) - 1;
      const head =
        early > 0
          ? `Ran out ${shortDate(ranOut)} · ${early} days early`
          : `Ran out ${shortDate(ranOut)} · on the last day`;
      return p.left < 0 ? `${head} · ${formatCurrency(-p.left)} over` : head;
    }
    case "cut-short":
      return `Next money came ${shortDate(addDays(p.end, 1))} · ${formatCurrency(p.left)} left`;
    default:
      return "";
  }
}
