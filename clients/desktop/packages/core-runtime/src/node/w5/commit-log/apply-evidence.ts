import type { W5FileConflict } from './apply';
import { isRecord } from './is-record';

export function isW5FileConflict(value: unknown): value is W5FileConflict {
  return (
    isRecord(value) &&
    typeof value.path === 'string' &&
    value.path.length > 0 &&
    (value.expected === null ||
      (typeof value.expected === 'string' &&
        /^[a-f0-9]{64}$/.test(value.expected))) &&
    (value.actual === null ||
      (typeof value.actual === 'string' && /^[a-f0-9]{64}$/.test(value.actual)))
  );
}

export function isCleanConflictEvidence(
  value: unknown,
): value is { conflicts: W5FileConflict[]; written: string[] } {
  return (
    isRecord(value) &&
    Object.keys(value).every(
      (key) => key === 'conflicts' || key === 'written',
    ) &&
    Array.isArray(value.conflicts) &&
    value.conflicts.length > 0 &&
    value.conflicts.every(isW5FileConflict) &&
    Array.isArray(value.written) &&
    value.written.length === 0
  );
}

const TRANSIENT_WRITE_ERROR =
  /^(?:ENOSPC|EDQUOT|EIO|EMFILE|ENFILE|EAGAIN|EBUSY): /;

export function isTransientUnwrittenFailureEvidence(
  value: unknown,
): value is { conflicts: []; written: []; error: string } {
  return (
    isRecord(value) &&
    Object.keys(value).every(
      (key) => key === 'conflicts' || key === 'written' || key === 'error',
    ) &&
    Array.isArray(value.conflicts) &&
    value.conflicts.length === 0 &&
    Array.isArray(value.written) &&
    value.written.length === 0 &&
    typeof value.error === 'string' &&
    TRANSIENT_WRITE_ERROR.test(value.error)
  );
}

export const W5_LAUNCH_HEAL_OPERATIONS: readonly string[] = [
  'w5.worktree_list.write',
];
