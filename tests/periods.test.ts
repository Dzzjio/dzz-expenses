import { expect, test } from "bun:test";

import {
  activePeriod,
  addDays,
  buildPeriods,
  daysInclusive,
  expectedEndFor,
  periodVerdict,
  type IncomeRow,
} from "../src/lib/periods";

function inc(
  id: string,
  amount: number,
  received: string,
  expectedEnd: string,
  created = "2026-01-01T00:00:00Z",
): IncomeRow {
  return {
    id,
    user_id: "u",
    amount,
    received_date: received,
    expected_end_date: expectedEnd,
    created_at: created,
  };
}

test("daysInclusive / addDays", () => {
  expect(daysInclusive("2026-12-01", "2026-12-31")).toBe(31);
  expect(daysInclusive("2026-12-02", "2026-12-01")).toBe(0);
  expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  expect(addDays("2026-03-29", 1)).toBe("2026-03-30"); // DST week in EU
});

test("active period: card numbers from the spec example", () => {
  // €400, Dec 1–31, today Dec 12, €224 spent
  const [p] = buildPeriods(
    [inc("a", 400, "2026-12-01", "2026-12-31")],
    [{ amount: 224, expense_date: "2026-12-05" }],
    "2026-12-12",
  );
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
  const [p] = buildPeriods(
    [inc("a", 100, "2026-12-01", "2026-12-10")],
    [
      { amount: 1, expense_date: "2026-11-30" },
      { amount: 2, expense_date: "2026-12-01" },
      { amount: 4, expense_date: "2026-12-10" },
      { amount: 8, expense_date: "2026-12-11" },
    ],
    "2026-12-20",
  );
  expect(p.spent).toBe(6);
});

test("lasted", () => {
  const [p] = buildPeriods(
    [inc("a", 100, "2026-12-01", "2026-12-10")],
    [{ amount: 55, expense_date: "2026-12-03" }],
    "2026-12-20",
  );
  expect(p.status).toBe("ended");
  expect(p.outcome).toBe("lasted");
  expect(p.left).toBe(45);
  expect(p.daysElapsed).toBe(10);
  expect(periodVerdict(p)).toContain("Lasted the full 10 days");
});

test("ran out exactly on the amount, with overspend after", () => {
  const [p] = buildPeriods(
    [inc("a", 100, "2026-12-01", "2026-12-31")],
    [
      { amount: 60, expense_date: "2026-12-05" },
      { amount: 40, expense_date: "2026-12-22" },
      { amount: 10, expense_date: "2026-12-25" },
    ],
    "2027-01-05",
  );
  expect(p.ranOutOn).toBe("2026-12-22");
  expect(p.outcome).toBe("ran-out");
  expect(p.left).toBe(-10);
  expect(periodVerdict(p)).toContain("9 days early");
});

test("next payment cuts the previous period short; no carry-over", () => {
  const periods = buildPeriods(
    [inc("a", 200, "2026-12-01", "2026-12-31"), inc("b", 200, "2026-12-15", "2026-12-31")],
    [
      { amount: 120, expense_date: "2026-12-10" },
      { amount: 30, expense_date: "2026-12-15" },
    ],
    "2026-12-20",
  );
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
  const [b, a] = buildPeriods(
    [
      inc("a", 100, "2026-12-01", "2026-12-31", "2026-12-01T08:00:00Z"),
      inc("b", 100, "2026-12-01", "2026-12-31", "2026-12-01T09:00:00Z"),
    ],
    [{ amount: 10, expense_date: "2026-12-01" }],
    "2026-12-05",
  );
  expect(a.income.id).toBe("a");
  expect(a.spent).toBe(0);
  expect(a.daysElapsed).toBe(0);
  expect(a.avgDaily).toBe(0);
  expect(a.outcome).toBe("cut-short");
  expect(b.spent).toBe(10);
});

test("future payment is upcoming and bounds the current one", () => {
  const periods = buildPeriods(
    [inc("a", 100, "2026-12-01", "2026-12-31"), inc("b", 100, "2026-12-20", "2027-01-20")],
    [],
    "2026-12-10",
  );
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

test("expectedEndFor: quick durations", () => {
  expect(expectedEndFor("2026-12-01", "week")).toBe("2026-12-07");
  expect(expectedEndFor("2026-12-01", "2weeks")).toBe("2026-12-14");
  expect(expectedEndFor("2026-12-01", "month")).toBe("2026-12-31");
  expect(expectedEndFor("2026-01-15", "month")).toBe("2026-02-14");
  expect(expectedEndFor("2026-12-31", "month")).toBe("2027-01-30");
  // No Feb 31: ends on the last day of February
  expect(expectedEndFor("2026-01-31", "month")).toBe("2026-02-28");
  expect(expectedEndFor("2028-01-30", "month")).toBe("2028-02-29");
});

test("projection past the period end means on track: no run-out date", () => {
  // €100 for Dec 1–10, €20 spent by Dec 5 → €4/day, 80 left → would last 20 more days
  const [p] = buildPeriods(
    [inc("a", 100, "2026-12-01", "2026-12-10")],
    [{ amount: 20, expense_date: "2026-12-02" }],
    "2026-12-05",
  );
  expect(p.avgDaily).toBeCloseTo(4);
  expect(p.projectedRunOut).toBeNull();
});

test("cents add up exactly: spending the whole amount in decimals runs out", () => {
  const [p] = buildPeriods(
    [inc("a", 30.3, "2026-12-01", "2026-12-31")],
    [
      { amount: 10.1, expense_date: "2026-12-02" },
      { amount: 20.2, expense_date: "2026-12-03" },
    ],
    "2027-01-05",
  );
  expect(p.ranOutOn).toBe("2026-12-03");
  expect(p.left).toBe(0);
});
