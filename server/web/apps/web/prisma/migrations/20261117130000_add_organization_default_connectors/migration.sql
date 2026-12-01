-- CAN-6246: an organization's default connections, kept beside its other
-- defaults. Not published to Datastream (the table never was).
ALTER TABLE "organization_capability_defaults" ADD COLUMN "connector_items" JSONB NOT NULL DEFAULT '[]';
