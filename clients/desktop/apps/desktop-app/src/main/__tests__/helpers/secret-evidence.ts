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
