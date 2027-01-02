import type { DesktopInstrumentationContext } from '@canopy/desktop-instrumentation';
import type { DestructiveRecoveryRecord } from '@canopy/desktop-shared/node/w5-destructive-journal';
import { sanitizedDestructiveCode } from '@canopy/core-runtime/node/archive/io/destructive-failure-code';

export {
  destructiveErrorProperty,
  destructiveFailureCode,
  sanitizedDestructiveCode,
} from '@canopy/core-runtime/node/archive/io/destructive-failure-code';

const failureRecords = new WeakMap<object, DestructiveRecoveryRecord>();

export function rememberDestructiveFailure(
  error: unknown,
  record: DestructiveRecoveryRecord,
): void {
  if (typeof error === 'object' && error !== null) {
    const previous = failureRecords.get(error);
    if (
      !previous ||
      (previous.operationId === record.operationId &&
        (record.steps.length > 0 || previous.steps.length === 0))
    )
      failureRecords.set(error, {
        version: record.version,
        operationId: record.operationId,
        operation: record.operation,
        trigger: record.trigger,
        workspaceId: record.workspaceId,
        worktreeId: record.worktreeId,
        createdAt: record.createdAt,
        directoryIdentity: null,
        state: record.state,
        steps: record.steps.map(({ phase, state, code }) => ({
          phase,
          state,
          code,
        })),
        ownedPaths: [],
      });
  }
}

export function destructiveFailureRecord(
  error: unknown,
): DestructiveRecoveryRecord | undefined {
  return typeof error === 'object' && error !== null
    ? failureRecords.get(error)
    : undefined;
}

const safePhases = new Set([
  'archive-recovery-holds',
  'teardown-script',
  'live-state-teardown',
  'retained-payload-capture',
  'git-capture',
  'provider-capture',
  'checkout-quarantine',
  'git-worktree-removal',
  'quarantine-directory-removal',
  'branch-deletion',
  'branch-delete-ref',
  'file-quarantine',
  'retained-git-cleanup',
  'pipeline-cleanup',
  'turn-diff-cleanup',
  'retained-manifest-commit',
  'git-capture-completion',
  'sidecar-cleanup',
  'compatibility-symlinks',
  'canonical-row-removal',
  'browser-retirement',
  'deferred-browser-retirement',
  'watcher-commit',
  'temporary-workspace-cleanup',
  'checkout-removal',
  'directory-removal',
  'git-worktree-unregister',
  'checkout-directory-removal',
  'checkout-native-removal',
  'session-teardown',
  'cowork-deletion',
  'cowork-summaries-removal',
  'workspace-directory-removal',
  'workspace-non-w5-children-removal',
  'managed-repository-removal',
  'canonical-index-removal',
  'archived-git-refs',
  'chat-search-rows',
  'chat-search-repair',
]);

export function sanitizedDestructivePhase(phase: string): string {
  if (safePhases.has(phase)) return phase;
  if (phase.startsWith('sidecar:')) return 'sidecar';
  if (phase.startsWith('discard:')) return 'discard';
  if (phase.startsWith('child:')) return 'child';
  return 'unknown';
}

export function destructiveJournalDiagnostic(
  record: DestructiveRecoveryRecord | undefined,
): DesktopInstrumentationContext {
  const steps =
    record?.steps.map((step) => ({
      phase: sanitizedDestructivePhase(step.phase),
      state: step.state,
    })) ?? [];
  const index = record?.steps.findIndex((step) => step.state !== 'done') ?? -1;
  const stopping = index >= 0 ? steps[index] : undefined;
  return {
    operation: record?.operation ?? 'unknown',
    operationId: record?.operationId ?? 'unknown',
    journal_stopping_phase:
      stopping?.phase ?? `between:${steps[steps.length - 1]?.phase ?? 'start'}`,
    journal_stopping_state: stopping?.state ?? 'between',
    journal_steps: JSON.stringify(steps),
    journal_step_code: sanitizedDestructiveCode(
      record?.steps[index >= 0 ? index : steps.length - 1]?.code,
    ),
  };
}
