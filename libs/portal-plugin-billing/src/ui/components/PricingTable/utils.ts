import type { PublicPricingPlanPeriodDTO } from "@/types/subscription";

type PeriodWithFreeFlag = PublicPricingPlanPeriodDTO & { allow_free?: boolean };

/**
 * A plan with no period, a $0 period, or an explicit allow_free period is part
 * of the default free entitlement. It must never open checkout.
 */
export function isFreePeriod(period?: PeriodWithFreeFlag): boolean {
  if (!period) return true;
  return period.price_usd <= 0 || period.allow_free === true;
}
