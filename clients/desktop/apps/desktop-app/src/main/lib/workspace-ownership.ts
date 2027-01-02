import { withW5RepositoryLocks } from './w5-repository-locks';
import { w5RecordReadPaths } from './paths';
import { serializeWorkspaceMutation } from './chat-project-operation-queue';
import type { HookOverrides } from '@canopy/desktop-shared/hooks';
import type { WorkspaceOwnerBinding } from '@canopy/desktop-shared/types';
import {
  getWorkspaceIndexRepository,
  readWorkspaceIndexEntries,
} from './sidebar-items';
import {
  WORKSPACE_INDEX_STORAGE,
  WORKSPACE_MANIFEST_STORAGE,
  withStorageAdmission,
} from './w5-storage';
import {
  readWorkspaceConfigDetailed,
  WorkspaceConfigUnreadableError,
  type WorkspaceOwnership,
  type WorkspaceOwnershipRead,
  type WorkspaceOwnershipUpdate,
} from './workspace-persistence';
import {
  applyAdoptedWorkspaceRelease,
  applyPersonalCatalogIdDecision,
  applyWorkspaceCloudBindingDecision,
  applyWorkspaceOwnerDecision,
  applyWorkspaceOwnershipDecision,
} from './workspace-ownership-decision-port';
import type { WorkspaceCloudBindingCompare } from './worktree-record-decisions';

export type WorkspaceOwnershipRecordRefusal = 'binding-mismatch';

export class WorkspaceOwnershipRecordRefusedError extends Error {
  constructor(
    readonly reason: WorkspaceOwnershipRecordRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'WorkspaceOwnershipRecordRefusedError';
  }
}

const BINDING_MISMATCH_MESSAGE =
  'Existing workspace has a different organization binding';

export type WorkspaceOwnerRecordSource =
  | 'org_project_materialization'
  | 'organization_access_loss';

export interface WorkspaceOwnerRecord {
  workspaceId: string;
  source: WorkspaceOwnerRecordSource;
  update: (
    current: Extract<WorkspaceOwnershipRead, { authority: 'ok' }>,
  ) => WorkspaceOwnership | null;
}

export function recordWorkspaceOwner(
  record: WorkspaceOwnerRecord,
): Promise<WorkspaceOwnershipUpdate> {
  return applyWorkspaceOwnerDecision(record.workspaceId, (current) => {
    const next = record.update(current);
    return (
      next && {
        kind: 'ownership.owner',
        owner: next.owner,
        ownershipTransfer: next.ownershipTransfer,
        ...(Object.prototype.hasOwnProperty.call(next, 'detachedOwner')
          ? { detachedOwner: next.detachedOwner }
          : {}),
      }
    );
  });
}

export interface OrganizationOwnerRefresh {
  workspaceId: string;
  source: 'org_project_reclaim';
  owner: Extract<WorkspaceOwnerBinding, { type: 'organization' }>;
}

export async function refreshOrganizationOwner(
  refresh: OrganizationOwnerRefresh,
): Promise<Extract<WorkspaceOwnerBinding, { type: 'organization' }>> {
  const { status, held } = await applyWorkspaceOwnerDecision(
    refresh.workspaceId,
    { kind: 'ownership.organization.refresh', owner: refresh.owner },
  );
  if (!held || (status !== 'written' && status !== 'declined')) {
    throw new WorkspaceOwnershipRecordRefusedError(
      'binding-mismatch',
      BINDING_MISMATCH_MESSAGE,
    );
  }
  return held;
}

export interface PersonalCatalogIdRecord {
  workspaceId: string;
  source: 'personal_catalog_sync' | 'cloud_project_binding';
  allowed: () => Promise<boolean>;
}

export function recordPersonalCatalogId(
  record: PersonalCatalogIdRecord,
): Promise<string | undefined> {
  return applyPersonalCatalogIdDecision(
    record.workspaceId,
    { kind: 'ownership.personal-catalog-id' },
    record.allowed,
  );
}

export interface WorkspaceCloudBindingRecord {
  workspaceId: string;
  source: 'cloud_project_binding';
  update: WorkspaceCloudBindingCompare;
}

export function recordWorkspaceCloudBinding(
  record: WorkspaceCloudBindingRecord,
): Promise<WorkspaceOwnershipUpdate> {
  return applyWorkspaceCloudBindingDecision(record.workspaceId, record.update);
}

export interface OrganizationHookBindingsRecord {
  workspaceId: string;
  repoId?: string;
  source: 'hook_resolution';
  sourceHooks: HookOverrides | undefined;
  localHooks: HookOverrides | undefined;
  owner: WorkspaceOwnerBinding | undefined;
}

export async function recordOrganizationHookBindings(
  record: OrganizationHookBindingsRecord,
): Promise<{
  hooks: HookOverrides | undefined;
  owner: WorkspaceOwnerBinding | undefined;
}> {
  return applyWorkspaceOwnershipDecision(record.workspaceId, {
    kind: 'ownership.hook-bindings',
    ...(record.repoId === undefined ? {} : { repoId: record.repoId }),
    sourceHooks: record.sourceHooks,
    localHooks: record.localHooks,
    owner: record.owner,
  });
}

export interface HookExecutionContextRebind {
  workspaceId: string;
  source: 'background_execution_rebinding';
  previousContext: string;
  nextContext: string;
}

export async function rebindWorkspaceHookExecutionContexts(
  rebind: HookExecutionContextRebind,
): Promise<string[]> {
  return applyWorkspaceOwnershipDecision(rebind.workspaceId, {
    kind: 'ownership.hook-contexts.rebind',
    previousContext: rebind.previousContext,
    nextContext: rebind.nextContext,
  });
}

export interface AdoptedWorkspaceRelease {
  workspaceId: string;
  source: 'org_project_adoption_rollback';
  instanceId: string;
}

export function releaseAdoptedWorkspace(
  ...args: Parameters<typeof releaseAdmittedAdoptedWorkspace>
): Promise<boolean> {
  return withStorageAdmission(
    [WORKSPACE_INDEX_STORAGE, WORKSPACE_MANIFEST_STORAGE],
    () => releaseAdmittedAdoptedWorkspace(...args),
  );
}

async function releaseAdmittedAdoptedWorkspace(
  release: AdoptedWorkspaceRelease,
): Promise<boolean> {
  return serializeWorkspaceMutation(async (): Promise<boolean> => {
    const { workspaceId, instanceId } = release;
    const indexRepository = getWorkspaceIndexRepository();
    const isIndexed = async (): Promise<boolean> =>
      (await indexRepository.read()).entries.some(
        (entry) => entry.id === workspaceId,
      );
    if (
      !(await isIndexed()) ||
      (await readWorkspaceConfigDetailed(workspaceId)).authority ===
        'unreadable'
    )
      return true;
    const decided = { released: true };
    await withW5RepositoryLocks(
      [
        { kind: 'index', path: w5RecordReadPaths.index() },
        { kind: 'manifest', path: w5RecordReadPaths.manifest(workspaceId) },
      ],
      async (): Promise<void> => {
        try {
          decided.released = await applyAdoptedWorkspaceRelease(workspaceId, {
            kind: 'ownership.adoption.release',
            instanceId,
            index: { kind: 'ownership.adoption.release.index', workspaceId },
          });
        } catch (error) {
          if (!(error instanceof WorkspaceConfigUnreadableError)) throw error;
        }
      },
    );
    if (decided.released) await readWorkspaceIndexEntries();
    return decided.released;
  });
}
