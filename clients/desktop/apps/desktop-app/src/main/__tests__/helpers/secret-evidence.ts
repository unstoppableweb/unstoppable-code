/*
 * Redaction evidence for the CAN-8608 goldens. `JSON.stringify` skips
 * non-enumerable properties, so it never sees an error's message, stack or
 * cause, which the error reporter reads. This walk reads every own property,
 * enumerable or not, plus an error's inherited `name`.
 */

/** The path of every string in `value` that contains `secret`. */
export function secretPaths(value: unknown, secret: string): string[] {
  const found: string[] = [];
  const seen = new WeakSet<object>();
  const visit = (current: unknown, path: string): void => {
    if (typeof current === 'string') {
      if (current.includes(secret)) found.push(path);
      return;
    }
    if (typeof current !== 'object' || current === null) return;
    if (seen.has(current)) return;
    seen.add(current);
    const keys: (string | symbol)[] = Reflect.ownKeys(current);
    if (current instanceof Error) keys.push('name');
    for (const key of keys)
      visit(Reflect.get(current, key), `${path}.${String(key)}`);
  };
  visit(value, '$');
  return found;
}
