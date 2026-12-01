ALTER TABLE "workspace_operations" ADD COLUMN "canonical_operation_id" INTEGER NULL REFERENCES "workspace_operations"("id") ON DELETE CASCADE;

CREATE INDEX "workspace_operations_canonical_operation_id_idx" ON "workspace_operations"("canonical_operation_id");
