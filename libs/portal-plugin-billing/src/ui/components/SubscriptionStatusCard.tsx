import { useBillingContext } from "@/ui/context/BillingContext";
import { useManagementCapabilities } from "@/hooks/useManagementCapabilities";
import { cn } from "@lumeweb/portal-framework-ui-core";
import { StatusHeader } from "./SubscriptionStatusCard/StatusHeader";
import { PlanDetails } from "./SubscriptionStatusCard/PlanDetails";
import { QuotaSummary } from "./SubscriptionStatusCard/QuotaSummary";
import { PausedStatus } from "./SubscriptionStatusCard/PausedStatus";
import { CancellationStatus } from "./SubscriptionStatusCard/CancellationStatus";

interface SubscriptionStatusCardProps {
  className?: string;
}

export function SubscriptionStatusCard({ className }: SubscriptionStatusCardProps) {
  const { subscription, plans, findCurrentPlan } = useBillingContext();
  const { data: capabilities, isLoading: capabilitiesLoading } = useManagementCapabilities(
    {},
    { isSubscribed: subscription.data?.is_subscribed }
  );

  const subscriptionData = subscription.data;
  const currentPlan = findCurrentPlan();

  if (subscription.isBusy) {
    return (
      <div className={cn("border-border/30 bg-secondary/30 rounded-lg border p-6", className)}>
        <p className="text-muted-foreground">Loading subscription...</p>
      </div>
    );
  }

  if (!subscriptionData?.is_subscribed) {
    const freePlan = plans?.all?.find(
      (plan) =>
        plan.pricing_periods.length === 0 ||
        plan.pricing_periods.every((period) => period.price_usd <= 0),
    );

    return (
      <div className={cn("border-border/30 bg-secondary/30 rounded-lg border p-6", className)}>
        <p className="font-medium">{freePlan?.name ?? "Free"} plan — current</p>
        <p className="text-muted-foreground mt-1 text-sm">
          Included by default. No payment or checkout required.
        </p>
      </div>
    );
  }

  return (
    <div className={cn("border-border/30 bg-secondary/30 rounded-lg border p-6", className)}>
      <StatusHeader
        gatewayType={subscriptionData.gateway_type}
        managementMode={capabilities?.management_mode}
        isLoading={capabilitiesLoading}
      />

      <PlanDetails planInfo={currentPlan} />

      <QuotaSummary />

      {subscriptionData.paused_at && (
        <PausedStatus pausedAt={subscriptionData.paused_at} />
      )}

      {subscriptionData.will_cancel_at && !subscriptionData.paused_at && (
        <CancellationStatus willCancelAt={subscriptionData.will_cancel_at} onAborted={subscription.silentRefetch} />
      )}
    </div>
  );
}
