-- Capability metadata is operator-owned. Existing routes remain text-only until qualified.
ALTER TABLE "ai_gateway_models" ADD COLUMN "supports_images" BOOLEAN NOT NULL DEFAULT false;
