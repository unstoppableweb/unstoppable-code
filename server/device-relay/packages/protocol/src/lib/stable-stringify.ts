function isStringKeyedRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, val: unknown) => {
    if (isStringKeyedRecord(val)) {
      return Object.fromEntries(
        Object.keys(val)
          .sort()
          .map((key): [string, unknown] => [key, val[key]]),
      );
    }
    return val;
  });
}
