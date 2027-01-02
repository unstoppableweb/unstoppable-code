import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';

export const IPC_ERROR_CHAIN_MAX_DEPTH = 4;

function ownValue(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  try {
    return Reflect.get(value, key);
  } catch {
    return undefined;
  }
}

function links(value: unknown): unknown[] {
  const next: unknown[] = [];
  try {
    if (value instanceof CanopyOperationError) next.push(value.runtimeCause);
  } catch {}
  next.push(ownValue(value, 'cause'));
  return next.filter((link) => link !== undefined && link !== null);
}

export function ipcErrorChain(thrown: unknown): readonly unknown[] {
  const visited = new Set<unknown>();
  const chain: unknown[] = [];
  let level: unknown[] = [thrown];
  for (
    let depth = 0;
    depth <= IPC_ERROR_CHAIN_MAX_DEPTH && level.length > 0;
    depth++
  ) {
    const next: unknown[] = [];
    for (const value of level) {
      if (visited.has(value)) continue;
      visited.add(value);
      chain.push(value);
      next.push(...links(value));
    }
    level = next;
  }
  return chain;
}

export function findInIpcErrorChain<T>(
  thrown: unknown,
  match: (value: unknown) => value is T,
): T | undefined {
  for (const value of ipcErrorChain(thrown)) {
    try {
      if (match(value)) return value;
    } catch {}
  }
  return undefined;
}
