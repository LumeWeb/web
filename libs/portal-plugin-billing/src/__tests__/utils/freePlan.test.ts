import { describe, expect, it } from "vitest";

import type { PublicPricingPlanResponse } from "@/types/subscription";
import { findFreePlan, isFreePeriod } from "@/ui/components/PricingTable/utils";

function plan(
  id: number,
  periods: PublicPricingPlanResponse["pricing_periods"],
): PublicPricingPlanResponse {
  return {
    id,
    name: `Plan ${id}`,
    description: "",
    currency: "USD",
    features: [],
    pricing_periods: periods,
  };
}

describe("isFreePeriod", () => {
  it("treats a missing period and a $0 period as free", () => {
    expect(isFreePeriod(undefined)).toBe(true);
    expect(isFreePeriod({ id: 1, cadence: "monthly", price_usd: 0, quota_plan_id: 7 })).toBe(true);
  });

  it("does not treat a paid period as free", () => {
    expect(isFreePeriod({ id: 1, cadence: "monthly", price_usd: 10, quota_plan_id: 4 })).toBe(false);
  });
});

describe("findFreePlan", () => {
  it("resolves a single free plan when several look free", () => {
    const noPeriod = plan(1, []);
    const zeroPrice = plan(2, [
      { id: 2, cadence: "monthly", price_usd: 0, quota_plan_id: 7 },
    ]);

    expect(findFreePlan([noPeriod, zeroPrice])?.id).toBe(2);
  });

  it("returns a plan with a free period even when other periods are paid", () => {
    const freemium = plan(3, [
      { id: 3, cadence: "monthly", price_usd: 0, quota_plan_id: 7 },
      { id: 4, cadence: "yearly", price_usd: 50, quota_plan_id: 4 },
    ]);

    expect(findFreePlan([freemium])?.id).toBe(3);
  });

  it("falls back to a plan with no periods when no priced plan is free", () => {
    expect(findFreePlan([plan(6, [])])?.id).toBe(6);
  });
  it("resolves the free plan for the selected cadence", () => {
    const noPeriod = plan(1, []);
    const freemium = plan(3, [
      { id: 3, cadence: "monthly", price_usd: 0, quota_plan_id: 7 },
      { id: 4, cadence: "yearly", price_usd: 50, quota_plan_id: 4 },
    ]);

    expect(findFreePlan([freemium, noPeriod], "monthly")?.id).toBe(3);
    expect(findFreePlan([freemium, noPeriod], "yearly")?.id).toBe(1);
  });

  it("does not mark a paid cadence as free when there is no default plan", () => {
    const freemium = plan(3, [
      { id: 3, cadence: "monthly", price_usd: 0, quota_plan_id: 7 },
      { id: 4, cadence: "yearly", price_usd: 50, quota_plan_id: 4 },
    ]);

    expect(findFreePlan([freemium], "yearly")).toBeUndefined();
  });


  it("returns undefined when no plan is free", () => {
    const paid = plan(4, [
      { id: 5, cadence: "monthly", price_usd: 10, quota_plan_id: 4 },
    ]);

    expect(findFreePlan([paid])).toBeUndefined();
  });
});
