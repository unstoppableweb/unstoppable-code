import { CanopyErrorKindSchema } from '@canopy/protocol/canopy-core';
import { isRecord } from './error-properties';

const ERROR_NAMES: ReadonlySet<unknown> = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'AbortError',
  'TimeoutError',
]);

export function errorCategory(error: unknown): string {
  if (!isRecord(error)) return 'unknown';
  if (isRecord(error.payload))
    return (
      CanopyErrorKindSchema.safeParse(error.payload.kind).data ?? 'unknown'
    );
  return typeof error.name === 'string' && ERROR_NAMES.has(error.name)
    ? error.name
    : 'unknown';
}
