-- Bot modes (CAN-10152): an organization's default Bot mode and the highest
-- mode its members can use. NULL is not set. `organization_configs` is
-- published whole-table, so the columns replicate without a publication change.
ALTER TABLE "organization_configs" ADD COLUMN "bot_default_mode" VARCHAR(32),
ADD COLUMN "bot_max_mode" VARCHAR(32);
