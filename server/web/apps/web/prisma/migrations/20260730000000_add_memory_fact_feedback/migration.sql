CREATE TYPE "MemoryFeedbackRating" AS ENUM ('LIKE', 'DISLIKE');

CREATE TABLE memory_fact_feedback (
    id SERIAL PRIMARY KEY,
    organization_id INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    fact_id UUID NOT NULL REFERENCES memory_facts(id) ON DELETE CASCADE,
    user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    rating "MemoryFeedbackRating",
    comment TEXT,
    created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT memory_fact_feedback_rating_or_comment
        CHECK (rating IS NOT NULL OR comment IS NOT NULL)
);

CREATE INDEX memory_fact_feedback_org_fact
    ON memory_fact_feedback(organization_id, fact_id);
CREATE INDEX memory_fact_feedback_user
    ON memory_fact_feedback(user_id);
