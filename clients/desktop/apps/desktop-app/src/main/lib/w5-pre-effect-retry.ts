import { AsyncLocalStorage } from 'node:async_hooks';
import { W5FileWriteRefusedError } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import { recordW5Work } from '@canopy/desktop-shared/node/work-counters';
import { currentW5CommitScope } from './w5-commit-scope';
import { logMainProcessWarn } from './main-process-logging';

interface PreEffectUnit {
  scoped: boolean;
  running: boolean;
}

const units = new AsyncLocalStorage<PreEffectUnit>();
let attempts = 1;

function currentUnit(): PreEffectUnit | undefined {
  const unit = units.getStore();
  return unit?.running ? unit : undefined;
}

export type W5ConflictDisposition =
  | 'retried'
  | 'exhausted'
  | 'post-effect'
  | 'surfaced';

function countConflict(
  operation: string,
  disposition: W5ConflictDisposition,
  kind = 'fingerprint',
): void {
  recordW5Work(`conflict.${operation}.${kind}.${disposition}`);
  if (disposition === 'retried') recordW5Work('retry.attempt');
  logMainProcessWarn('W5 record commit conflict', {
    operation,
    kind,
    disposition,
  });
}

export const W5_DAEMON_PRE_EFFECT_ATTEMPTS = 3;

export function setW5PreEffectAttempts(next: number): () => void {
  if (!Number.isSafeInteger(next) || next < 1)
    throw new Error('W5 pre-effect attempts must be a positive integer');
  const previous = attempts;
  attempts = next;
  return (): void => {
    attempts = previous;
  };
}

export function noteW5CommitScopeOpened(): void {
  const unit = currentUnit();
  if (unit) unit.scoped = true;
}

export function recordW5PortConflict(operation: string, kind: string): void {
  if (kind === 'fingerprint' && currentUnit()) return;
  countConflict(operation, 'surfaced', kind);
}

export async function runW5PreEffectUnit<T>(
  operation: string,
  work: () => Promise<T>,
): Promise<T> {
  if (attempts <= 1 || currentUnit() || currentW5CommitScope()) return work();
  for (let attempt = 1; ; attempt += 1) {
    const unit: PreEffectUnit = { scoped: false, running: true };
    try {
      return await units.run(unit, work);
    } catch (error) {
      if (!(error instanceof W5FileWriteRefusedError)) throw error;
      if (unit.scoped) {
        countConflict(operation, 'post-effect');
        throw error;
      }
      if (attempt >= attempts) {
        countConflict(operation, 'exhausted');
        throw error;
      }
      countConflict(operation, 'retried');
    } finally {
      unit.running = false;
    }
  }
}

export async function runW5DecisionOnlyUnit<T>(
  operation: string,
  work: () => Promise<T>,
): Promise<T> {
  if (attempts <= 1 || currentUnit() || currentW5CommitScope()) return work();
  for (let attempt = 1; ; attempt += 1) {
    const unit: PreEffectUnit = { scoped: false, running: true };
    try {
      return await units.run(unit, work);
    } catch (error) {
      if (!(error instanceof W5FileWriteRefusedError)) throw error;
      if (attempt >= attempts) {
        countConflict(operation, 'exhausted');
        throw error;
      }
      countConflict(operation, 'retried');
    } finally {
      unit.running = false;
    }
  }
}
