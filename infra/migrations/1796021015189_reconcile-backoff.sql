-- Up Migration

-- M7 chaos finding (docs/DECISIONS.md ADR-056). How many times the reconciler re-enqueued this row
-- (rules 2 and 3) since a worker last took it. Each repeat waits twice as long (grace, 2x, 4x ... 32x),
-- so a delivery that only waits in a long Kafka backlog no longer gets a new copy every grace period.
-- The worker sets it back to 0 when it claims, defers or parks the row.
-- A constant default: PostgreSQL adds the column without rewriting the table.
ALTER TABLE deliveries ADD COLUMN requeue_count int NOT NULL DEFAULT 0;

-- Down Migration

ALTER TABLE deliveries DROP COLUMN requeue_count;
