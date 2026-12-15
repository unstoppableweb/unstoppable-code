-- CAN-10044 rule B1: a workflow automation share's plugin pins, stored beside
-- the document. Additive: two nullable columns; existing rows and readers are
-- unchanged.
ALTER TABLE "automations" ADD COLUMN "pipeline_plugin_pins" JSONB;

ALTER TABLE "automation_public_shares" ADD COLUMN "pinned_pipeline_plugin_pins" JSONB;
