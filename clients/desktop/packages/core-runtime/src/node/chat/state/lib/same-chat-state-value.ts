import { isRecord } from '../../../type-guards';

/**
 * Whether two chat state values hold the same JSON data. Unlike
 * `isDeepStrictEqual` it ignores prototypes: chat state views share stored
 * values with the store and copy others, so a caller's value and the stored
 * one can come from different realms (Jest's `structuredClone` does), and a
 * tab whose transcript a read didn't select carries its own prototype
 * (CAN-10236). For JSON data only: it compares own enumerable string keys,
 * so `Date`, `Map` and `Set` values all compare equal.
 */
export function sameChatStateValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
      return false;
    return a.every((item: unknown, index) =>
      sameChatStateValue(item, b[index]),
    );
  }
  if (!isRecord(a) || !isRecord(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(b, key) &&
      sameChatStateValue(a[key], b[key]),
  );
}
