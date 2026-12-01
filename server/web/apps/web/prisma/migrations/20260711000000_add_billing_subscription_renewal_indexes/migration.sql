-- Renewal-sweep candidate-scan indexes (subscription renewal processor).
-- Q2 of the sweep selects due ACTIVE renewals by (status, current_period_end)
-- and Q3 selects PAST_DUE retries by (status, next_renewal_retry_at); without
-- these the daily sweep sequential-scans billing_subscriptions as it grows.

-- CreateIndex
CREATE INDEX "billing_subscriptions_status_current_period_end_idx" ON "billing_subscriptions"("status", "current_period_end");

-- CreateIndex
CREATE INDEX "billing_subscriptions_status_next_renewal_retry_at_idx" ON "billing_subscriptions"("status", "next_renewal_retry_at");
