import { resolve } from 'node:path';

export type LocalMemoryRunKind =
  | 'consolidation'
  | 'rebuild'
  | 'restore'
  | 'first_enable';

const running = new Map<string, LocalMemoryRunKind>();

export function isLocalMemoryConsolidationRunning(scopeDir: string): boolean {
  return running.has(resolve(scopeDir));
}

export function isLocalMemoryRebuildRunning(scopeDir: string): boolean {
  return running.get(resolve(scopeDir)) === 'rebuild';
}

export function beginLocalMemoryConsolidationRun(
  scopeDir: string,
  kind: LocalMemoryRunKind = 'consolidation',
): boolean {
  const key = resolve(scopeDir);
  if (running.has(key)) return false;
  running.set(key, kind);
  return true;
}

export function endLocalMemoryConsolidationRun(scopeDir: string): void {
  running.delete(resolve(scopeDir));
}
