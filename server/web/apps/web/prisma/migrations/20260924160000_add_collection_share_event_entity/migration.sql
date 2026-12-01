-- Collection audience changes use the existing share_events table. This is an
-- enum-only change: no table or column is added, so datastream_publication does
-- not need a column-list update.
ALTER TYPE "ShareEventEntityType" ADD VALUE 'COLLECTION';
