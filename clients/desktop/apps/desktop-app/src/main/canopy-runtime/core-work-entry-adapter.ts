import { IdentifierValidationError } from '@canopy/core-runtime/node/identifiers';
import {
  createWorkEntryLifecycleHandlers,
  WorkEntryRemovalRefusedError,
  WorkEntryWorkspaceRefusedError,
  type WorkEntryLifecycleHost,
  type WorkEntryRemovalRefusal,
} from '@canopy/core-runtime/node/work-entries';
import type * as WorkEntryRepositoryModule from '../lib/work-entry-repository';
import type { DesktopDomainAdapter } from './desktop-runtime';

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
  const [{ PrimaryChatProtectedError }, { LiveDelegationsError }] =
    await Promise.all([
      import('../bots/primary-chat'),
      import('../agents/delegation/activity'),
    ]);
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
      return await deleteWorkEntry({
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
    },
  };
}
