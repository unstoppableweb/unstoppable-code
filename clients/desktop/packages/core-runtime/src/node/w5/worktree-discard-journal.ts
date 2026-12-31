import type { WorktreeDiscardTargetKind } from '@canopy/protocol/remote-control/shell';
import type { DestructiveRecoveryRecord } from '@canopy/protocol/remote-control/shell/lifecycle-journal';
import { isValidId } from '../identifiers';
import {
  worktreeCheckoutNameOfRow,
  worktreeSavedReferencesOfRow,
  worktreeStorageKeyOfRow,
  type CapturedWorktreeKeys,
  type WorktreeKeyRow,
} from './worktree-storage-keys';

export function anotherRowUsesCheckout(
  captured: Pick<CapturedWorktreeKeys, 'worktreeId' | 'checkoutName'>,
  rows: readonly Pick<WorktreeKeyRow, 'uuid' | 'displayName'>[],
): boolean {
  return rows.some(
    (row) =>
      row.uuid !== captured.worktreeId &&
      worktreeCheckoutNameOfRow(row) === captured.checkoutName,
  );
}

export function discardKeyRefusal(
  captured: CapturedWorktreeKeys,
  rows: readonly WorktreeKeyRow[],
): 'unverifiable-target' | 'evidence-mismatch' | null {
  if (!isValidId(captured.checkoutName) || !isValidId(captured.storageKey))
    return 'unverifiable-target';
  if (anotherRowUsesCheckout(captured, rows)) return 'evidence-mismatch';
  for (const row of rows) {
    if (row.uuid === captured.worktreeId) continue;
    const references = worktreeSavedReferencesOfRow(row);
    if (
      references.includes(captured.worktreeId) ||
      references.includes(captured.storageKey)
    )
      return 'evidence-mismatch';
  }
  return null;
}

export function savedKeysDifferFromRow(
  saved: DestructiveRecoveryRecord['capturedKeys'],
  row: WorktreeKeyRow | null | undefined,
): boolean {
  if (!saved || !row) return false;
  return (
    saved.checkoutName !== worktreeCheckoutNameOfRow(row) ||
    saved.storageKey !== worktreeStorageKeyOfRow(row)
  );
}

export type GitCleanupOutcome =
  | 'cleaned'
  | 'refs-unlisted'
  | 'skipped'
  | 'failed';

export const GIT_CLEANUP_OUTCOMES: readonly GitCleanupOutcome[] = [
  'cleaned',
  'refs-unlisted',
  'skipped',
  'failed',
];

export const QUARANTINE_CONTENTS_REFUSED = 'verified-quarantine-contents';

export function refusedQuarantineContents(
  record: DestructiveRecoveryRecord,
): boolean {
  return record.steps.some(
    (step) =>
      step.state === 'pending' && step.code === QUARANTINE_CONTENTS_REFUSED,
  );
}

export const TARGET_PHASE_PREFIX = 'discard:target:';
export const GIT_RESULT_PHASE_PREFIX = 'discard:git-result:';
export const SOURCE_SET_PHASE_PREFIX = 'discard:source-set:';

export function sourceSetPhaseOf(
  sources: readonly { repoId: string }[],
): `discard:${string}` {
  return `${SOURCE_SET_PHASE_PREFIX}${JSON.stringify(
    sources.map((source) => source.repoId),
  )}`;
}

export function lastSourceSetPhase(
  record: DestructiveRecoveryRecord | undefined,
): string | undefined {
  let last: string | undefined;
  for (const step of record?.steps ?? [])
    if (step.state === 'done' && step.phase.startsWith(SOURCE_SET_PHASE_PREFIX))
      last = step.phase;
  return last;
}

function recordedSourceSet(
  record: DestructiveRecoveryRecord,
): Set<string> | null {
  const phase = lastSourceSetPhase(record);
  if (phase === undefined) return null;
  try {
    const ids: unknown = JSON.parse(
      phase.slice(SOURCE_SET_PHASE_PREFIX.length),
    );
    return Array.isArray(ids) &&
      ids.every((id): id is string => typeof id === 'string')
      ? new Set(ids)
      : null;
  } catch {
    return null;
  }
}

export function missingRowSourceScope(
  record: DestructiveRecoveryRecord,
): ReadonlySet<string> {
  return (
    recordedSourceSet(record) ?? new Set(recordedGitCleanup(record).keys())
  );
}
export const REMOVAL_ORDER: readonly WorktreeDiscardTargetKind[] = [
  'recreated-checkout-path',
  'live-checkout',
  'git-quarantine',
  'files-only-recovery',
];

export function removedByEarlierAttempts(
  resume: DestructiveRecoveryRecord,
  remaining: readonly { kind: WorktreeDiscardTargetKind }[],
): WorktreeDiscardTargetKind[] {
  return REMOVAL_ORDER.filter(
    (kind) =>
      resume.steps.some(
        (step) => step.phase === `${TARGET_PHASE_PREFIX}${kind}`,
      ) && !remaining.some((target) => target.kind === kind),
  );
}

export function recordedGitCleanup(
  resume: DestructiveRecoveryRecord,
): Map<string, GitCleanupOutcome> {
  const byRepo = new Map<string, GitCleanupOutcome>();
  for (const step of resume.steps) {
    if (
      step.state !== 'done' ||
      !step.phase.startsWith(GIT_RESULT_PHASE_PREFIX)
    )
      continue;
    const rest = step.phase.slice(GIT_RESULT_PHASE_PREFIX.length);
    const separator = rest.indexOf(':');
    const outcome = GIT_CLEANUP_OUTCOMES.find(
      (candidate) => candidate === rest.slice(0, separator),
    );
    if (separator < 0 || !outcome) continue;
    byRepo.set(rest.slice(separator + 1), outcome);
  }
  return byRepo;
}

export function resumedGitCleanup(
  resume: DestructiveRecoveryRecord,
  sources: readonly { repoId: string }[],
): { repoId: string; outcome: GitCleanupOutcome }[] {
  const recorded = recordedGitCleanup(resume);
  return [
    ...sources.map((source) => ({
      repoId: source.repoId,
      outcome: recorded.get(source.repoId) ?? ('failed' as const),
    })),
    ...Array.from(recorded)
      .filter(([repoId]) => sources.every((source) => source.repoId !== repoId))
      .map(([repoId, outcome]) => ({ repoId, outcome })),
  ];
}
