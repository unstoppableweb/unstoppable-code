-- Scope feedback-derived eval pairs to the organization whose search produced
-- them. Null keeps globally curated/synthetic slices org-agnostic; evaluator
-- reads filter to `organization_id IS NULL OR organization_id = <target>`.
ALTER TABLE memory_eval_pairs
    ADD COLUMN organization_id INT REFERENCES organizations(id) ON DELETE CASCADE;

CREATE INDEX memory_eval_pairs_organization
    ON memory_eval_pairs(organization_id);
