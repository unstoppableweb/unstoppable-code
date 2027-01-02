import { z } from 'zod';

export const WorkerJsonValueSchema = z
  .unknown()
  .refine((value) => isJsonValue(value), 'Expected JSON-safe data');

function isJsonValue(value: unknown): boolean {
  try {
    JSON.stringify(value);
  } catch {
    return false;
  }
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    if (
      next === null ||
      typeof next === 'string' ||
      typeof next === 'boolean' ||
      (typeof next === 'number' && Number.isFinite(next))
    )
      continue;
    if (typeof next !== 'object') return false;
    if (Array.isArray(next)) {
      const items: readonly unknown[] = next;
      for (const item of items) pending.push(item);
      continue;
    }
    const prototype: unknown = Object.getPrototypeOf(next);
    if (prototype !== Object.prototype && prototype !== null) return false;
    const members: readonly unknown[] = Object.values(next);
    for (const member of members) pending.push(member);
  }
  return true;
}
