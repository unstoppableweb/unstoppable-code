import { IdentifierValidationError } from '@canopy/core-runtime/node/identifiers';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  createWorkEntryLifecycleHandlers,
  WorkEntryRemovalRefusedError,
  WorkEntryUpdateRefusedError,
  WorkEntryWorkspaceRefusedError,
  type WorkEntryLifecycleHost,
  type WorkEntryRemovalRefusal,
} from '@canopy/core-runtime/node/work-entries';
import type * as WorkEntryRepositoryModule from '../lib/work-entry-repository';
import type { DesktopDomainAdapter } from './desktop-runtime';
import { LiveDelegationsError } from '@canopy/core-runtime/node/agent/session';

/*
 * `core.workEntry` writes on the in-process desktop dispatcher (CAN-4727).
 * The Work Entry modules load on first use, so composing the dispatcher keeps
 * them off Electron startup, as the IPC handlers do.
 */
let repositoryModule: typeof WorkEntryRepositoryModule | undefined;
async function loadRepository(): Promise<typeof WorkEntryRepositoryModule> {
  repositoryModule ??= await import('../lib/work-entry-repository');
  return repositoryModule;
}

/**
 * The refusal `deleteWorkEntry` and its preflight gave, by class or by the
 * exact message they throw; anything else stays untyped.
 */
async function removalRefusal(
  error: Error,
  entryId: string,
): Promise<WorkEntryRemovalRefusal | undefined> {
  const { PrimaryChatProtectedError } = await import('../bots/primary-chat');
  if (
    error instanceof PrimaryChatProtectedError ||
    error.message === 'The legacy App Advisor global slot cannot be deleted'
  )
    return 'protected';
  if (error.message === `Unknown work entry ${entryId}`) return 'notFound';
  if (error instanceof LiveDelegationsError) return 'activeWork';
  if (error.message === 'The Work Entry changed before deletion.')
    return 'incarnationChanged';
  return undefined;
}

/**
 * The two refusals the runtime-start reservation gives a rename or a status
 * change while the entry is being removed. Both are raised before the update
 * writes anything.
 */
const REMOVAL_IN_PROGRESS_MESSAGES: ReadonlySet<string> = new Set([
  'This worktree is being archived. Retry after archiving finishes.',
  'This workspace target is being automatically deleted. Retry after deletion finishes.',
]);

/**
 * The summary and telemetry refresh after an update gets past the checks,
 * written or not, wherever it ran (adapted from work-entry-mutations.ts).
 */
export async function afterWorkEntryUpdate(
  workspaceId: string,
  entryId: string,
): Promise<void> {
  if (!isBotProjectId(workspaceId)) {
    const { emitStandaloneWorkEntrySummary } =
      await import('../services/standalone-chat-service');
    emitStandaloneWorkEntrySummary();
  }
  const { getTelemetrySyncPort } =
    await import('../services/telemetry-sync-port');
  void getTelemetrySyncPort()
    .refreshWorktreeMetadata(workspaceId, entryId)
    .catch(() => undefined);
}

export const DESKTOP_WORK_ENTRY_HOST: WorkEntryLifecycleHost = {
  async resolveWorkspace(workspaceId) {
    const { assertWorkEntryWorkspace, CoworkWorkspaceNotRegisteredError } =
      await import('../lib/work-entry-mutations');
    try {
      return assertWorkEntryWorkspace(workspaceId);
    } catch (error) {
      if (error instanceof CoworkWorkspaceNotRegisteredError)
        throw new WorkEntryWorkspaceRefusedError('workspaceUnavailable', error);
      if (
        error instanceof Error &&
        !(error instanceof IdentifierValidationError)
      )
        throw new WorkEntryWorkspaceRefusedError(
          'notWorkEntryWorkspace',
          error,
        );
      throw error;
    }
  },
  async reorder(workspaceId, entryIds, options) {
    const { workEntryRepository } = await loadRepository();
    return workEntryRepository.reorderWithRevision(
      workspaceId,
      entryIds,
      options,
    );
  },
  async assertWritableScope(workspaceId) {
    const { assertWritableScope } = await import('../lib/read-only-scope');
    try {
      assertWritableScope(workspaceId);
    } catch (error) {
      if (error instanceof Error)
        throw new WorkEntryRemovalRefusedError('readOnlyScope', error);
      throw error;
    }
  },
  // The existing deletion path, rollback included (CAN-4727).
  async delete(workspaceId, entryId, options) {
    const { deleteWorkEntry } = await import('../lib/work-entry-delete');
    try {
      const { prepareWorkEntryRemovalOnDaemon } =
        await import('./daemon-work-entry-route');
      const commitRemoval = await prepareWorkEntryRemovalOnDaemon(
        workspaceId,
        entryId,
        options.lockAfterArchive,
      );
      return await deleteWorkEntry({
        commitRemoval,
        workspaceId,
        entryId,
        lockAfterArchive: options.lockAfterArchive,
        onArchiveCommitted: options.onArchiveCommitted,
      });
    } catch (error) {
      const refusal =
        error instanceof Error
          ? await removalRefusal(error, entryId)
          : undefined;
      if (refusal !== undefined && error instanceof Error)
        throw new WorkEntryRemovalRefusedError(refusal, error);
      throw error;
    }
  },
  // The existing update path, then `afterWorkEntryUpdate`.
  async update(workspaceId, entryId, patch) {
    const { updateWorkEntry } = await import('../lib/cowork-work-entries');
    let updated: boolean;
    try {
      updated = await updateWorkEntry(workspaceId, entryId, patch);
    } catch (error) {
      if (
        error instanceof Error &&
        REMOVAL_IN_PROGRESS_MESSAGES.has(error.message)
      )
        throw new WorkEntryUpdateRefusedError('removalInProgress', error);
      throw error;
    }
    await afterWorkEntryUpdate(workspaceId, entryId);
    return updated;
  },
  async isRetired(workspaceId) {
    const { workEntryRepository } = await loadRepository();
    return workEntryRepository.isRetired(workspaceId);
  },
  // A write loaded the repository first, so the signal stays synchronous.
  onListChanged(workspaceId) {
    repositoryModule?.notifyWorkEntryListChanged(workspaceId);
  },
};

export function createCoreWorkEntryAdapter(
  host: WorkEntryLifecycleHost = DESKTOP_WORK_ENTRY_HOST,
): DesktopDomainAdapter {
  const handlers = createWorkEntryLifecycleHandlers(host);
  return {
    instructions: {
      'core.workEntry.reorder': handlers['core.workEntry.reorder'],
      'core.workEntry.delete': handlers['core.workEntry.delete'],
      'core.workEntry.update': handlers['core.workEntry.update'],
    },
  };
}
