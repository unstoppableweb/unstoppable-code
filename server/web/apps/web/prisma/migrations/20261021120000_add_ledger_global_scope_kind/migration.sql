-- Global (workflow) Agent Ledger scopes (CAN-4545), step 1 of 2.
--
-- Only adds the enum value. PostgreSQL refuses to use a value added in the
-- same transaction, so every statement that names 'GLOBAL' (the owner CHECK,
-- the audience table's default and CHECK) is in the next migration.
--
-- Additive: no existing row changes, and nothing writes a GLOBAL scope until
-- the mirror advertises `ledger-global-v1`.

-- AlterEnum
ALTER TYPE "LedgerScopeKind" ADD VALUE 'GLOBAL';
