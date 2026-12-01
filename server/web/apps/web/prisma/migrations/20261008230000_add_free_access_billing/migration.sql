ALTER TABLE "billing_accounts" ADD COLUMN "credit_price_override_usd" DECIMAL(12,4);
ALTER TABLE "billing_subscriptions" ADD COLUMN "billing_stopped_at" TIMESTAMP(3);
