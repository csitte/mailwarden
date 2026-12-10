import { describe, expect, it } from "vitest";
import { DEFAULT_CALL_BUDGET_SECONDS, deadlineIn, passed, resolveCallBudgetMs } from "../src/budget.js";

describe("MAILWARDEN_CALL_BUDGET", () => {
  it("defaults to 45 seconds, unset or empty", () => {
    expect(DEFAULT_CALL_BUDGET_SECONDS).toBe(45);
    expect(resolveCallBudgetMs({})).toBe(45_000);
    expect(resolveCallBudgetMs({ MAILWARDEN_CALL_BUDGET: "" })).toBe(45_000);
    expect(resolveCallBudgetMs({ MAILWARDEN_CALL_BUDGET: "  " })).toBe(45_000);
  });

  it("takes whole seconds from 10 to 3600", () => {
    expect(resolveCallBudgetMs({ MAILWARDEN_CALL_BUDGET: "10" })).toBe(10_000);
    expect(resolveCallBudgetMs({ MAILWARDEN_CALL_BUDGET: " 290 " })).toBe(290_000);
    expect(resolveCallBudgetMs({ MAILWARDEN_CALL_BUDGET: "3600" })).toBe(3_600_000);
  });

  // A value meant as a limit must not run as another one: stop the start instead.
  it.each(["9", "3601", "0", "-30", "45.5", "45s", "1e3", "ninety", "0x30"])("refuses %s", (v) => {
    expect(() => resolveCallBudgetMs({ MAILWARDEN_CALL_BUDGET: v })).toThrow(/MAILWARDEN_CALL_BUDGET is invalid/);
  });
});

describe("deadline", () => {
  it("has passed once the clock reaches it, and never without one", () => {
    let t = 1000;
    const d = deadlineIn(500, () => t);
    expect(d).toMatchObject({ at: 1500, budgetMs: 500 });
    expect(passed(d)).toBe(false);
    t = 1499;
    expect(passed(d)).toBe(false);
    t = 1500;
    expect(passed(d)).toBe(true);
    expect(passed(undefined)).toBe(false);
  });
});
