import type {
  CheckoutUIResponse,
  PublicPricingPlanPeriodDTO,
  PublicPricingPlanResponse,
} from "@/types/subscription";
import { useState } from "react";
import { useCheckout } from "@/hooks/useCheckout";
import { usePricingPlans } from "@/hooks/usePricingPlans";
import { useSubscriptionStatus } from "@/hooks/useSubscriptionStatus";
import { FragmentRenderer } from "@/ui/components/FragmentRenderer";
import { Button, Card, CardContent, CardHeader, CardTitle, cn, Label, Switch, lazyIcon } from "@lumeweb/portal-framework-ui-core";
import { PlanCard } from "./PricingTable/PlanCard";
import { findFreePlan, isFreePeriod } from "./PricingTable/utils";
const ArrowLeft = lazyIcon("ArrowLeft");


interface PricingTableProps {
  className?: string;
}

export function PricingTable({ className }: PricingTableProps) {
  const [cadence, setCadence] = useState<string>("monthly");
  const [checkoutResponse, setCheckoutResponse] = useState<CheckoutUIResponse | null>(null);
  const [selectedPlanId, setSelectedPlanId] = useState<string | null>(null);

  const [selectedPeriodId, setSelectedPeriodId] = useState<number | null>(null);

  const plansHook = usePricingPlans();
  const subscriptionHook = useSubscriptionStatus();
  const checkout = useCheckout({
    planId: selectedPlanId ?? "",
    periodId: selectedPeriodId ?? undefined,
    queryOptions: { enabled: !!selectedPlanId },
  });

  const plans = plansHook.data?.data ?? [];
  const currentPlanPeriodId = subscriptionHook.data?.pricing_plan_period_id;
  let freePlanId: number | undefined;
  if (subscriptionHook.isReady && !subscriptionHook.data?.is_subscribed) {
    freePlanId = findFreePlan(plans, cadence)?.id;
  }

  function handleSubscribe(plan: PublicPricingPlanResponse, period: PublicPricingPlanPeriodDTO) {
    setSelectedPlanId(String(plan.id));
    setSelectedPeriodId(period.id);
  }

  // Render checkout fragment when ready
  if (checkout.isReady && selectedPlanId) {
    return (
      <FragmentRenderer
        fragments={checkout.data!.fragments}
      />
    );
  }

  // Render pricing plans
  return (
    <div className={cn("mx-auto max-w-4xl", className)}>
      <div className="mb-8 flex items-center justify-center gap-3">
        <Label className="text-muted-foreground text-sm">Monthly</Label>
        <Switch
          checked={cadence === "yearly"}
          onCheckedChange={(checked: boolean) => {
            if (checked) {
              setCadence("yearly");
              return;
            }
            setCadence("monthly");
          }}
        />
        <Label className="text-muted-foreground text-sm">Yearly</Label>
      </div>

      {plansHook.isBusy && <div className="text-center">Loading plans...</div>}

      {plansHook.hasError && (
        <div className="text-center text-red-500">
          Failed to load pricing plans. Please try again later.
        </div>
      )}

      <div className="grid gap-6 md:grid-cols-3">
        {plans.map((plan) => {
          const period = plan.pricing_periods.find((p) => p.cadence === cadence);

          // Free/default plans may have no pricing periods — still render them
          // so users can see every tier. A plan with no period is free.
          if (!period && plan.pricing_periods.length > 0) return null;

          const matchesCurrentPeriod =
            period !== undefined && currentPlanPeriodId === period.id;
          const matchesFreePlan = freePlanId === plan.id && isFreePeriod(period);
          const isCurrentPlan = matchesCurrentPeriod || matchesFreePlan;

          return (
            <PlanCard
              key={plan.id}
              isCurrentPlan={isCurrentPlan}
              onSubscribe={handleSubscribe}
              period={period}
              plan={plan}
            />
          );
        })}
      </div>
    </div>
  );
}
