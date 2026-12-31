import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import { W5CommitRefusedError } from '../../w5/commit-log/errors';
import { QUARANTINE_CONTENTS_REFUSED } from '../../w5/worktree-discard-journal';

const safeCodes = new Set([
  'ENAMETOOLONG',
  'EAGAIN',
  'EDQUOT',
  'STORAGE_UNAVAILABLE',
  'WRITER_UNAVAILABLE',
  'UNSUPPORTED_SCHEMA',
  'unavailable',
  'outcome-unknown',
  'malformed',
  'ARCHIVE_IO_FAILED',
  'ARCHIVE_IO_CANCELLED',
  'ARCHIVE_IO_CHILD_STILL_RUNNING',
  'ARCHIVE_IO_GIT_TIMEOUT',
  'ARCHIVE_IO_GIT_RECOVERY_REQUIRED',
  'GIT_CAPTURE_CONFLICTS',
  'GIT_CAPTURE_INTENT_TO_ADD',
  'GIT_CAPTURE_DIRTY_SUBMODULE',
  'GIT_CAPTURE_NESTED_REPOSITORY',
  'GIT_CAPTURE_TRANSFORMING_ATTRIBUTE',
  'GIT_CAPTURE_EXTERNAL_TRANSFORMING_ATTRIBUTE',
  'TEARDOWN_TIMEOUT',
  'TEARDOWN_FAILED',
  'external.disk_full',
  'external.removal_not_permitted',
  'external.offline',
  'ARCHIVE_TURN_DIFF_CLEANUP_FAILED',
  'EBUSY',
  'EPERM',
  'EACCES',
  'ENOENT',
  'ENOSPC',
  'ETIMEDOUT',
  'EIO',
  'EINVAL',
  'ELOOP',
  'ENOTDIR',
  'EISDIR',
  'ENOTEMPTY',
  'EEXIST',
  'EROFS',
  'EMFILE',
  'ENFILE',
  'EXDEV',
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'URIError',
  'EvalError',
  'AggregateError',
  'AbortError',
  'AutoArchiveTeardownFailedError',
  'WorktreeArchiveRefusedError',
  'WorkspaceDeletionRefusedError',
  'W5RevisionConflictError',
  'W5CommitLogHostError',
  'W5RecordOverloadedError',
  'W5FileWriteRefusedError',
  'W5CommitLogError',
  'W5ProcessFileLockTimeoutError',
  'WorktreeRegistryUnreadableError',
  'WORKTREE_WRITERS_ACTIVE',
  'WORKTREE_WRITER_INSPECTION_INCOMPLETE',
  'WORKTREE_PROCESSES_ALIVE',
  'live-state:writer-check',
  'live-state:pipelines',
  'live-state:shell-scripts',
  'live-state:sessions',
  'live-state:claude-terminal',
  'live-state:worker-terminal',
  'identity-conflict',
  'revision-conflict',
  'key-reused',
  'outcome-expired',
  'in-progress',
  'recovery-required',
  'unapplied-change',
  'unknown-reservation',
  'invalid-state',
  QUARANTINE_CONTENTS_REFUSED,
]);

const safeErrorClasses = new Set(
  [...safeCodes].filter((code) => code.endsWith('Error')),
);

export function sanitizedDestructiveCode(value: unknown): string {
  return typeof value === 'string' && safeCodes.has(value) ? value : 'unknown';
}

export function destructiveErrorProperty(error: unknown, key: string): unknown {
  try {
    return (typeof error === 'object' && error !== null) ||
      typeof error === 'function'
      ? Reflect.get(error, key)
      : undefined;
  } catch {
    return undefined;
  }
}

function explicitFailureCode(error: unknown): string {
  try {
    const reason = destructiveErrorProperty(error, 'reason');
    if (
      error instanceof W5CommitRefusedError &&
      error.details.check === QUARANTINE_CONTENTS_REFUSED
    )
      return QUARANTINE_CONTENTS_REFUSED;
    if (
      error instanceof W5CommitRefusedError &&
      typeof reason === 'string' &&
      [
        'identity-conflict',
        'revision-conflict',
        'key-reused',
        'outcome-expired',
        'in-progress',
        'recovery-required',
        'unapplied-change',
        'unknown-reservation',
        'invalid-state',
      ].includes(reason)
    )
      return reason;
    if (
      error instanceof Error &&
      destructiveErrorProperty(error, 'name') === 'W5CommitLogHostError' &&
      (reason === 'unavailable' ||
        reason === 'outcome-unknown' ||
        reason === 'malformed')
    )
      return reason;
  } catch {}
  return sanitizedDestructiveCode(destructiveErrorProperty(error, 'code'));
}

export function destructiveFailureCode(error: unknown): string {
  const pending = [{ error, depth: 0 }];
  const visited = new Map<unknown, number>();
  for (let index = 0; index < pending.length; index++) {
    const candidate = pending[index];
    if (!candidate) continue;
    const previous = visited.get(candidate.error);
    if (previous !== undefined && previous <= candidate.depth) continue;
    visited.set(candidate.error, candidate.depth);
    const code = explicitFailureCode(candidate.error);
    if (code !== 'unknown') return code;
    if (candidate.depth < 4) {
      for (const key of ['cause', 'underlying']) {
        const nested = destructiveErrorProperty(candidate.error, key);
        if (nested !== undefined)
          pending.push({ error: nested, depth: candidate.depth + 1 });
      }
    }
  }
  try {
    const code = sanitizedDestructiveCode(readErrorClassification(error)?.code);
    if (code !== 'unknown') return code;
  } catch {}
  try {
    if (!(error instanceof Error)) return 'unknown';
    const name = destructiveErrorProperty(error, 'name');
    return typeof name === 'string' && safeErrorClasses.has(name)
      ? name
      : 'Error';
  } catch {
    return 'unknown';
  }
}
