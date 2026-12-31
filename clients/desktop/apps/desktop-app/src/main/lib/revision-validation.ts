/**
 * An optional committed revision a caller holds from a read: absent, or a
 * whole non-negative number. Anything else is refused before the call runs,
 * so it never reaches a write unchecked.
 */
export function validateOptionalRevision(
  value: unknown,
  label: string,
): asserts value is number | undefined {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error(`Invalid ${label}: must be a whole non-negative number`);
}
