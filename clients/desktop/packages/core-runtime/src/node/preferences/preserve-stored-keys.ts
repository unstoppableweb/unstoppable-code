import type { PreferencesCodec } from './codec';

export type WithStoredKeys<T extends object, K extends string> = T &
  Partial<Record<K, unknown>>;

function hasOwn(source: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(source, key);
}

export function pickStoredKeys(
  value: object,
  keys: readonly string[],
): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const key of keys)
    if (hasOwn(value, key)) picked[key] = Reflect.get(value, key);
  return picked;
}

export function preserveStoredKeys<T extends object, K extends string>(
  inner: PreferencesCodec<T>,
  keys: readonly K[],
): PreferencesCodec<WithStoredKeys<T, K>> {
  function withStored(value: T, stored: object): WithStoredKeys<T, K> {
    const result: WithStoredKeys<T, K> = { ...value };
    for (const key of keys) {
      if (hasOwn(stored, key)) {
        result[key] = Reflect.get(stored, key);
      } else {
        delete result[key];
      }
    }
    return result;
  }
  function withoutKeys(patch: Partial<WithStoredKeys<T, K>>): Partial<T> {
    const result: Partial<WithStoredKeys<T, K>> = { ...patch };
    for (const key of keys) delete result[key];
    return result;
  }
  return {
    defaults: inner.defaults,
    normalize: (payload, view) =>
      withStored(inner.normalize(payload, view), payload),
    project: (value) => withStored(inner.project(value), value),
    inspect: (payload) => inner.inspect(payload),
    merge: (existing, patch, context) =>
      withStored(inner.merge(existing, withoutKeys(patch), context), existing),
  };
}
