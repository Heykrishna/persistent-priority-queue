-- Persistent Priority Queue — schema
-- Run once to initialise the database:
--   psql "$DATABASE_URL" -f db/schema.sql

CREATE TABLE IF NOT EXISTS pq_elements (
    -- Stable logical identity; survives heap re-orderings
    id          UUID              PRIMARY KEY,

    -- Numeric priority used for all heap comparisons (lower = higher urgency)
    priority    DOUBLE PRECISION  NOT NULL,

    -- Arbitrary caller payload stored as JSONB for flexibility
    value       JSONB             NOT NULL,

    -- Auditing / tie-breaking on equal priorities
    created_at  TIMESTAMP WITH TIME ZONE  DEFAULT now()
);

-- Supports efficient range scans for min / max queries (optional, nice to have)
CREATE INDEX IF NOT EXISTS idx_pq_priority ON pq_elements (priority);
