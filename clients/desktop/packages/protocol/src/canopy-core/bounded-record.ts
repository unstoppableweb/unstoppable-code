import type { z } from 'zod';

/**
 * Where a bounded record keeps its entry cap. The dispatcher's bounds walk
 * reads it and refuses a record past the cap before the record's entries are
 * parsed, since zod runs a record's own checks only after parsing every entry
 * (CAN-9223).
 */
export const CANOPY_MAX_ENTRIES_MARKER = Symbol.for('canopy.maxEntries');

/**
 * A record that holds at most `maxEntries` entries. The one cap declares
 * `maxProperties` for the catalog, adds the check for parsers that skip the
 * bounds walk, and marks the schema for the walk. `message` keeps the wording
 * of a count check the record already had. Apply it last: a later refine or
 * meta returns a copy without the mark.
 */
export function boundedRecord<T extends z.ZodRecord>(
  record: T,
  maxEntries: number,
  message = `Expected at most ${String(maxEntries)} entries`,
): T {
  const schema = record
    .refine((value) => Object.keys(value).length <= maxEntries, { message })
    .meta({ maxProperties: maxEntries });
  Object.defineProperty(schema, CANOPY_MAX_ENTRIES_MARKER, {
    value: maxEntries,
  });
  return schema;
}
