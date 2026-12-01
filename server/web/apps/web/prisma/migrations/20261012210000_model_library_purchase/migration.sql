ALTER TABLE billing_accounts
  ADD COLUMN model_library_unlocked_at TIMESTAMP(3),
  ADD COLUMN model_library_unlock_source VARCHAR(32);
CREATE TABLE billing_model_library_payments (
  stripe_payment_intent_id VARCHAR(64) PRIMARY KEY,
  billing_account_id INTEGER NOT NULL REFERENCES billing_accounts(id) ON DELETE CASCADE,
  settled_card_at TIMESTAMP(3),
  lost_dispute_ids TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  restored_dispute_ids TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP(3) NOT NULL
);
CREATE INDEX billing_model_library_payments_billing_account_id_settled_card_at_idx
  ON billing_model_library_payments(billing_account_id, settled_card_at);

CREATE TABLE billing_top_up_attempts (
  request_key VARCHAR(256) PRIMARY KEY,
  billing_account_id INTEGER NOT NULL REFERENCES billing_accounts(id) ON DELETE CASCADE,
  amount_usd DECIMAL(12,2) NOT NULL,
  parameters JSONB NOT NULL,
  stripe_payment_intent_id VARCHAR(64) UNIQUE,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP(3) NOT NULL
);
CREATE INDEX billing_top_up_attempts_billing_account_id_idx ON billing_top_up_attempts(billing_account_id);
