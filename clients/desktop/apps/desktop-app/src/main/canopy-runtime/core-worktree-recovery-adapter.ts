import { unavailableWorktreeRecovery } from '@canopy/protocol/remote-control/shell/worktree-recovery';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { DesktopDomainAdapter } from './desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import { isArchiveRecoveryReviewer } from './archive-recovery-reviewer';
import { listWorktreeRecoveryInDaemon } from '../lib/daemon-worktree-recovery-route';
import { validateId } from '../lib/validation';
import { assertWritableScope } from '../lib/read-only-scope';

// A cold-status read cannot revoke a confirmed action.
async function refreshRecoveryJournals(): Promise<void> {
  await (await import('./desktop-w5-recovery'))
    .getDesktopW5RecoveryController()
    .refreshJournals();
}

/** Core archive policy over the existing Electron-owned journal and worker evidence readers. */
export function createCoreWorktreeRecoveryAdapter(): DesktopDomainAdapter {
  return {
    instructions: {
      'core.worktree.recovery.resolve': async (params, context) => {
        if (!isArchiveRecoveryReviewer(context.caller, { portal: true }))
          throw new CanopyOperationError({
            kind: 'permission_denied',
            message: 'Archive resolution requires a user review.',
            retry: { kind: 'never' },
          });
        validateId(params.workspaceId, 'workspaceId');
        assertWritableScope(params.workspaceId);
        const result = await (
          await import('../lib/worktree-archive-resolution')
        ).resolveWorktreeArchive(params);
        await refreshRecoveryJournals().catch(() => undefined);
        return result;
      },
      'core.worktree.recovery.finish': async (params, context) => {
        if (!isArchiveRecoveryReviewer(context.caller, { portal: true }))
          throw new CanopyOperationError({
            kind: 'permission_denied',
            message: 'Archive Finish requires a user review.',
            retry: { kind: 'never' },
          });
        const result = await (
          await import('../lib/worktree-recovery-finish')
        ).finishWorktreeRecovery(params);
        // Re-enumerate the cold aggregate, retaining unrelated log/file/journal incidents.
        await refreshRecoveryJournals().catch(() => undefined);
        return result;
      },
      'core.worktree.recovery.setAside': async (params, context) => {
        if (!isArchiveRecoveryReviewer(context.caller, { portal: true }))
          throw new CanopyOperationError({
            kind: 'permission_denied',
            message: 'Setting an archive record aside requires a user review.',
            retry: { kind: 'never' },
          });
        validateId(params.workspaceId, 'workspaceId');
        assertWritableScope(params.workspaceId);
        const result = await (
          await import('../lib/worktree-recovery-set-aside')
        ).setAsideWorktreeRecovery(params);
        await refreshRecoveryJournals().catch(() => undefined);
        return result;
      },
    },
    queries: {
      'core.worktree.recovery.list': async (params, context) => {
        if (context.caller.authorityId !== LOCAL_DESKTOP_AUTHORITY_ID)
          throw new CanopyOperationError({
            kind: 'permission_denied',
            message: 'Recovery evidence belongs to this desktop.',
            retry: { kind: 'never' },
          });
        validateId(params.workspaceId, 'workspaceId');
        assertWritableScope(params.workspaceId);
        const { listWorktreeRecovery, readWithInFlightOperationIds } =
          await import('../lib/worktree-recovery-description');
        const { result, running } = await readWithInFlightOperationIds(() =>
          listWorktreeRecoveryInDaemon(params),
        );
        if (!result)
          throw new CanopyOperationError({
            kind: 'unavailable',
            message: 'Worktree recovery evidence is unavailable.',
            retry: { kind: 'same_request' },
          });
        if (!result.entries.length) return result;

        // Only main can qualify actions against live deletion leases,
        // archive cleanup and discard while those lifecycles are still here.
        const { describeWorktreeDiscard } =
          await import('../lib/worktree-discard');
        const local = await listWorktreeRecovery(
          params,
          describeWorktreeDiscard,
        );
        const offers = new Map(
          local.entries.map((entry) => [entry.diagnosis?.operationId, entry]),
        );
        return {
          ...result,
          check: result.check === 'ok' ? local.check : result.check,
          ...(local.unreadableEvidence && {
            unreadableEvidence: local.unreadableEvidence,
          }),
          entries: result.entries.flatMap((entry) => {
            const id =
              entry.diagnosis?.operationId ??
              (entry.evidence.kind === 'journal'
                ? entry.evidence.operationId
                : undefined);
            if (!params.operationId && id && running.has(id)) return [];

            // A second read may already see a new revision. Use the complete
            // live diagnosis and its own actions together, never graft an
            // offer onto stale evidence. Without a review, keep the evidence
            // visible but grant no action.
            const reviewed =
              entry.diagnosis && offers.get(entry.diagnosis.operationId);
            if (reviewed) return [reviewed];
            const { actions } = unavailableWorktreeRecovery(entry.subject, {
              intent: entry.intent,
              expectedCreatedAt: entry.subject.createdAt,
            });
            return [{ ...entry, actions }];
          }),
        };
      },
    },
  };
}
