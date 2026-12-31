export function validateOptionalRevision(
  value: unknown,
  label: string,
): asserts value is number | undefined {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error(`Invalid ${label}: must be a whole non-negative number`);
}
