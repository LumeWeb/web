import type { PublicPricingPlanPeriodDTO, PublicPricingPlanResponse } from "@/types/subscription";
import { PlanCard } from "./PlanCard";
import { isFreePeriod } from "./utils";

interface PlanGridProps {
  plans: PublicPricingPlanResponse[];
  cadence: string;
  currentPeriodId?: number;
  /** The single plan resolved as the default free entitlement, if any. */
  freePlanId?: number;
  onSubscribe: (plan: PublicPricingPlanResponse, period: PublicPricingPlanPeriodDTO) => void;
}

export function PlanGrid({
  plans,
  cadence,
  currentPeriodId,
  freePlanId,
  onSubscribe,
}: PlanGridProps) {
  return (
    <div className="grid gap-6 md:grid-cols-3">
      {plans.map((plan) => {
        const period = plan.pricing_periods.find((p) => p.cadence === cadence);

        // Free/default plans may have no pricing periods — still render them
        // so users can see every tier. A plan with no period is free.
        if (!period && plan.pricing_periods.length > 0) return null;

        const matchesCurrentPeriod = period !== undefined && currentPeriodId === period.id;
        const matchesFreePlan = freePlanId === plan.id && isFreePeriod(period);
        const isCurrentPlan = matchesCurrentPeriod || matchesFreePlan;

        return (
          <PlanCard
            key={plan.id}
            isCurrentPlan={isCurrentPlan}
            onSubscribe={onSubscribe}
            period={period}
            plan={plan}
          />
        );
      })}
    </div>
  );
}
