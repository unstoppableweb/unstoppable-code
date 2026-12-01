-- These internal cloud tables are not in the web datastream publication.
-- Only newly claimed chats opt in; legacy blank session identities are not proven absent.
ALTER TABLE cloud_chats ADD COLUMN core_provisioning_tracked BOOLEAN NOT NULL DEFAULT FALSE;
