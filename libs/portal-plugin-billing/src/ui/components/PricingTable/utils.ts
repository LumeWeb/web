import type { PublicPricingPlanPeriodDTO, PublicPricingPlanResponse } from "@/types/subscription";

/**
 * A plan with no period or a $0 period is part of the default free
 * entitlement. It must never open checkout.
 */
export function isFreePeriod(period?: PublicPricingPlanPeriodDTO): boolean {
  if (!period) return true;
  return period.price_usd <= 0;
}

/**
 * Resolve the single free entitlement plan once, so a catalog with more than
 * one free-looking plan does not mark several plans current at the same time.
 */
export function findFreePlan(
  plans: PublicPricingPlanResponse[],
): PublicPricingPlanResponse | undefined {
  return (
    plans.find((plan) => plan.pricing_periods.some((period) => isFreePeriod(period))) ??
    plans.find((plan) => plan.pricing_periods.length === 0)
  );
}
