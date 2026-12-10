import { Button, cn } from "@lumeweb/portal-framework-ui-core";
import type { ReactNode } from "react";
import type { PublicPricingPlanPeriodDTO, PublicPricingPlanResponse } from "@/types/subscription";
import { formatAmount } from "@/utils/formatAmount";
import { FeaturesList } from "./FeaturesList";
import { isFreePeriod } from "./utils";

interface PlanCardProps {
  plan: PublicPricingPlanResponse;
  period?: PublicPricingPlanPeriodDTO;
  isCurrentPlan: boolean;
  onSubscribe: (plan: PublicPricingPlanResponse, period: PublicPricingPlanPeriodDTO) => void;
}

function getButtonLabel(isCurrentPlan: boolean, free: boolean): string {
  if (isCurrentPlan) return "Current Plan";
  if (free) return "Included by default";
  return "Subscribe";
}

function getCadenceSuffix(cadence: string): string {
  if (cadence === "monthly") return "mo";
  return "yr";
}

export function PlanCard({ plan, period, isCurrentPlan, onSubscribe }: PlanCardProps) {
  const free = isFreePeriod(period);
  const checkoutDisabled = isCurrentPlan || free;
  const buttonLabel = getButtonLabel(isCurrentPlan, free);

  let buttonVariant: "default" | "outline" = "default";
  if (checkoutDisabled) {
    buttonVariant = "outline";
  }

  let priceContent: ReactNode;
  if (free) {
    priceContent = (
      <>
        <span className="text-3xl font-bold">Free</span>
        <span className="text-muted-foreground text-sm"> included by default</span>
      </>
    );
  } else {
    const paidPeriod = period!;
    priceContent = (
      <>
        <span className="text-3xl font-bold">{formatAmount(paidPeriod.price_usd)}</span>
        <span className="text-muted-foreground text-sm">
          /{getCadenceSuffix(paidPeriod.cadence)}
        </span>
      </>
    );
  }

  return (
    <div
      className={cn(
        "rounded-lg border p-6 transition-all",
        isCurrentPlan && "ring-primary ring-2",
      )}
    >
      <h3 className="text-lg font-semibold">{plan.name}</h3>
      <p className="text-muted-foreground mt-1 text-sm">{plan.description}</p>
      <div className="mt-4">{priceContent}</div>
      <Button
        className="mt-4 w-full"
        disabled={checkoutDisabled}
        onClick={() => {
          if (!free && period) onSubscribe(plan, period);
        }}
        variant={buttonVariant}
      >
        {buttonLabel}
      </Button>
      <div className="mt-6">
        <FeaturesList features={plan.features} />
      </div>
    </div>
  );
}
