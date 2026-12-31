import { BrowserProfileError } from '@canopy/desktop-shared/browser-profile-error';
import type { BrowserTaskSlot } from '@canopy/protocol/browser-profiles';
import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { prepareBrowserTaskRetirement } from '@canopy/desktop-shared/node/browser-profiles/lifecycle';
import { sameBrowserTaskOwner } from '@canopy/desktop-shared/node/browser-profiles/scope-references';
import {
  browserTaskOwnerIds,
  browserTaskScopesForOwnerIds,
  listBrowserTaskOwners,
  resolveBrowserTaskOwner,
  resolveRetainedBrowserTaskOwner,
} from '@canopy/desktop-shared/node/browser-profiles/owners';
import { getBrowserProfileService } from './browser-profile-service';
import { getBrowserService } from './browser-service-registry';
import { readWorktreeStagedGitQuarantine } from './staged-git-quarantine';
import { lstat } from 'node:fs/promises';
import { resolveWorkspaceWorktreeDir } from '../lib/workspace-persistence';
import { KeyedAsyncLock } from '../lib/keyed-async-lock';

const retirementAdmissions = new KeyedAsyncLock();
const exclusiveRetirements = new Set<string>();

async function recordTaskBrowserRetirement(
  projectId: string,
  worktreeId: string,
  exclusiveOwnerCreatedAt?: string,
  observeSlotExisted?: (existed: boolean) => void,
): Promise<string | null> {
  const service = getBrowserProfileService();
  await service.ensureReady();
  return retirementAdmissions.run(
    JSON.stringify([projectId, worktreeId]),
    async () => {
      const owner = await resolveBrowserTaskOwner(
        service.dataRoot,
        projectId,
        worktreeId,
      );
      if (
        exclusiveOwnerCreatedAt !== undefined &&
        owner?.createdAt !== exclusiveOwnerCreatedAt
      )
        throw new BrowserProfileError(
          'scope_retired',
          'The browser task identity changed before deletion.',
        );
      if (!owner) {
        observeSlotExisted?.(false);
        return null;
      }
      let slotExisted: boolean | undefined;
      const operationId = await prepareBrowserTaskRetirement(
        service.repository,
        service.dataRoot,
        owner,
        undefined,
        exclusiveOwnerCreatedAt === undefined,
        (prepared) => {
          slotExisted = prepared.slotExisted;
        },
      );
      if (observeSlotExisted) {
        if (slotExisted === undefined) {
          const slot = await service.repository.getTask(owner.scope);
          slotExisted =
            slot !== null && slot.ownerCreatedAt === owner.createdAt;
        }
        observeSlotExisted(slotExisted);
      }
      if (operationId && exclusiveRetirements.has(operationId))
        throw new BrowserProfileError(
          'operation_conflict',
          'Another operation is retiring this browser task.',
        );
      if (operationId && exclusiveOwnerCreatedAt !== undefined)
        exclusiveRetirements.add(operationId);
      return operationId;
    },
  );
}

export async function prepareTaskBrowserRetirement(
  projectId: string,
  worktreeId: string,
  exclusiveOwnerCreatedAt?: string,
  beforeDispose?: () => void,
): Promise<string | null> {
  const id = await recordTaskBrowserRetirement(
    projectId,
    worktreeId,
    exclusiveOwnerCreatedAt,
  );
  try {
    if (id) {
      beforeDispose?.();
      await (beforeDispose
        ? getBrowserService()?.disposeWorktreeViews(
            projectId,
            worktreeId,
            beforeDispose,
          )
        : getBrowserService()?.disposeWorktreeViews(projectId, worktreeId));
    }
  } catch (error) {
    if (id) await abortTaskBrowserRetirement(id);
    throw error;
  }
  return id;
}

export async function commitTaskBrowserRetirement(
  projectId: string,
  worktreeId: string,
  kind: 'owner_removed' | 'git_quarantine' = 'owner_removed',
  operationId?: string | null,
): Promise<boolean> {
  const service = getBrowserProfileService();
  const ownerScopes = browserTaskScopesForOwnerIds(projectId, worktreeId);
  const pending = (await service.repository.getRetirements()).filter(
    (entry) => {
      const ids = browserTaskOwnerIds(entry.scope);
      return (
        ids.projectId === projectId &&
        ownerScopes.some((scope) => sameBrowserTaskOwner(entry.scope, scope)) &&
        (operationId === undefined || entry.operationId === operationId)
      );
    },
  );
  if (pending.length > 1)
    throw new BrowserProfileError(
      'recovery_required',
      'Multiple browser task identities have pending retirement.',
    );
  for (const entry of pending) {
    await service.repository.commitRetirement(entry.operationId, {
      kind,
      ownerOperationId: entry.operationId,
    });
    exclusiveRetirements.delete(entry.operationId);
    await getBrowserService()?.cleanupRetiredTaskScratch(
      entry.scope,
      entry.incarnationId,
    );
  }
  await service.purgeRetired();
  const profileIds = await Promise.all(
    pending.map(
      async (entry) =>
        (await service.repository.getTask(entry.scope))?.taskProfileId,
    ),
  );
  return (await service.repository.getCleanupJobs()).some(
    (job) =>
      profileIds.includes(job.profileId) ||
      pending.some((entry) => entry.legacyPartition === job.partition),
  );
}

export async function abortTaskBrowserRetirement(
  operationId: string | null,
): Promise<void> {
  if (!operationId) return;
  const service = getBrowserProfileService();
  const pending = (await service.repository.getRetirements()).find(
    (entry) => entry.operationId === operationId,
  );
  if (pending) await service.repository.abortRetirement(operationId);
  exclusiveRetirements.delete(operationId);
}

export async function withBrowserTaskOwnerRemoval<T>(
  projectId: string,
  worktreeId: string,
  removeOwner: () => Promise<T>,
  decide?: (browser: { readonly browserUsed: boolean }) => Promise<void>,
): Promise<T> {
  if (!decide) {
    const operationId = await prepareTaskBrowserRetirement(
      projectId,
      worktreeId,
    );
    try {
      const result = await removeOwner();
      await commitTaskBrowserRetirement(projectId, worktreeId);
      return result;
    } catch (error) {
      await settleFailedTaskBrowserRetirement(operationId);
      throw error;
    }
  }
  let browserUsed = false;
  const operationId = await recordTaskBrowserRetirement(
    projectId,
    worktreeId,
    undefined,
    (existed) => {
      browserUsed = existed;
    },
  );
  try {
    await decide({ browserUsed });
  } catch (error) {
    await settleFailedTaskBrowserRetirement(operationId);
    throw error;
  }
  let disposalError: { readonly error: unknown } | undefined;
  if (operationId) {
    try {
      await getBrowserService()?.disposeWorktreeViews(projectId, worktreeId);
    } catch (error) {
      disposalError = { error };
    }
  }
  let settledResult: { readonly value: T } | undefined;
  let cleanupError: { readonly error: unknown } | undefined;
  try {
    settledResult = { value: await removeOwner() };
  } catch (error) {
    cleanupError = { error };
  }
  let commitError: { readonly error: unknown } | undefined;
  if (operationId) {
    try {
      await commitTaskBrowserRetirement(
        projectId,
        worktreeId,
        'owner_removed',
        operationId,
      );
    } catch (error) {
      commitError = { error };
    }
  }
  if (cleanupError) throw cleanupError.error;
  if (commitError) throw commitError.error;
  if (disposalError) throw disposalError.error;
  if (!settledResult) {
    throw new Error('Browser task owner removal did not settle.');
  }
  return settledResult.value;
}

export async function settleFailedTaskBrowserRetirement(
  operationId: string | null,
): Promise<void> {
  if (!operationId) return;
  const service = getBrowserProfileService();
  const pending = (await service.repository.getRetirements()).find(
    (entry) => entry.operationId === operationId,
  );
  if (!pending) return;
  const ids = browserTaskOwnerIds(pending.scope);
  const owner = await resolveRetainedBrowserTaskOwner(
    service.dataRoot,
    ids.projectId,
    ids.worktreeId,
  );
  const currentIds = owner ? browserTaskOwnerIds(owner.scope) : ids;
  if (!owner || owner.createdAt !== pending.ownerCreatedAt) {
    await commitTaskBrowserRetirement(
      currentIds.projectId,
      currentIds.worktreeId,
    );
    return;
  }
  if (pending.scope.kind === 'worktree') {
    const staged = await readWorktreeStagedGitQuarantine(
      currentIds.projectId,
      currentIds.worktreeId,
      pending.ownerCreatedAt,
    );
    if (staged === 'unresolved') return;
    if (staged?.teardown?.phase === 'verified') {
      await commitTaskBrowserRetirement(
        currentIds.projectId,
        currentIds.worktreeId,
        'git_quarantine',
      );
      return;
    }
    if (staged?.teardown) return;
    try {
      await lstat(
        await resolveWorkspaceWorktreeDir(
          currentIds.projectId,
          currentIds.worktreeId,
        ),
      );
    } catch {
      return;
    }
  }
  await abortTaskBrowserRetirement(operationId);
}

export async function prepareWorkspaceBrowserRetirement(
  projectId: string,
): Promise<Array<{ worktreeId: string; operationId: string | null }>> {
  const service = getBrowserProfileService();
  await service.ensureReady();
  const ids = new Set(
    (await service.repository.listTaskSlots())
      .map((slot) => {
        const owner = browserTaskOwnerIds(slot.scope);
        return {
          ...owner,
          worktreeId:
            slot.scope.kind === 'worktree'
              ? worktreeIdForSavedReference(owner.projectId, owner.worktreeId)
              : owner.worktreeId,
        };
      })
      .filter((owner) => owner.projectId === projectId)
      .map((owner) => owner.worktreeId),
  );
  for (const owner of await listBrowserTaskOwners(
    service.dataRoot,
    projectId,
    ids.size === 0,
  ))
    ids.add(owner.worktreeId);
  const prepared: Array<{ worktreeId: string; operationId: string | null }> =
    [];
  try {
    for (const worktreeId of Array.from(ids))
      prepared.push({
        worktreeId,
        operationId: await prepareTaskBrowserRetirement(projectId, worktreeId),
      });
  } catch (error) {
    for (const entry of prepared)
      await abortTaskBrowserRetirement(entry.operationId);
    throw error;
  }
  return prepared;
}

export async function retireRemovedBrowserTask(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  const service = getBrowserProfileService();
  let slot: BrowserTaskSlot | null = null;
  for (const scope of browserTaskScopesForOwnerIds(projectId, worktreeId)) {
    const candidate = await service.repository.getTask(scope);
    if (candidate && candidate.lifecycle !== 'retired') {
      slot = candidate;
      break;
    }
  }
  if (!slot) return;
  const owner = await resolveRetainedBrowserTaskOwner(
    service.dataRoot,
    projectId,
    worktreeId,
  );
  if (owner?.createdAt === slot.ownerCreatedAt) return;
  await prepareBrowserTaskRetirement(service.repository, service.dataRoot, {
    scope: slot.scope,
    projectId,
    worktreeId,
    createdAt: slot.ownerCreatedAt,
  });
  await getBrowserService()?.disposeWorktreeViews(projectId, worktreeId);
  await commitTaskBrowserRetirement(projectId, worktreeId);
}
