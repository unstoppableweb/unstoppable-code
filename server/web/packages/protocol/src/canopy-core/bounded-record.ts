import type { z } from 'zod';

export const CANOPY_MAX_ENTRIES_MARKER = Symbol.for('canopy.maxEntries');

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
