import {
  PIPELINE_EDITOR_PROJECT_ID,
  type ResolveWorkflowChatScopeResult,
  type WorkflowChatLocator,
} from '@canopy/desktop-shared/types';
import { posix, win32 } from 'node:path';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { isAddressableSharedPipelineRemoteId } from '@canopy/desktop-shared/pipelines/shared-pipeline-id';
import { isRecord } from '../lib/type-guards';
import { validateId } from '../lib/validation';
import {
  getWorkflowChatRegistry,
  WorkflowDraftReconciliationError,
  type ResolvedWorkflowChatScope,
  type WorkflowChatRegistry,
} from './workflow-chat-registry';
import {
  assertWorkflowChatScopeAccess,
  isSameWorkspaceContext,
  selectedWorkflowOwnerNow,
  selectedWorkflowSelectionRevisionNow,
  WorkflowChatScopeAccessError,
} from './workflow-scope-access';
import { workflowLibraryArchiveFailure } from './workflow-library-archive';
import {
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { withPipelineScheduleGuard } from '../pipelines/pipeline-schedule-guard';
import {
  isPipelineDefinitionClaimed,
  whenPipelineDefinitionRecovered,
} from '../pipelines/pipeline-install-intents';

export class WorkflowChatScopeOwnerChangedError extends Error {
  override readonly name = 'WorkflowChatScopeOwnerChangedError';
  constructor() {
    super("Another owner was selected while this workflow's chat opened.");
    classifyError(this, 'external.state_changed');
  }
}

const MAX_NAME_LENGTH = 512;

function isWorkflowName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_NAME_LENGTH &&
    // eslint-disable-next-line no-control-regex -- refusing control characters.
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function isRelativeWorkflowPath(value: unknown): value is string {
  if (
    !isWorkflowName(value) ||
    value.includes('\\') ||
    posix.isAbsolute(value) ||
    win32.isAbsolute(value)
  )
    return false;
  return value
    .split('/')
    .every((part) => part !== '' && part !== '.' && part !== '..');
}

const MAX_ID_LENGTH = 128;

function invalidLocator(label: string): Error {
  return classifyError(new Error(`Invalid ${label}`), 'input.not_accepted');
}

function opaqueId(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length > MAX_ID_LENGTH)
    throw invalidLocator(label);
  try {
    validateId(value, label);
  } catch {
    throw invalidLocator(label);
  }
  return value;
}

const USER_PIPELINE_ID = /^[A-Za-z0-9_-]+$/;

function userPipelineId(value: unknown): string {
  if (typeof value !== 'string' || !USER_PIPELINE_ID.test(value))
    throw invalidLocator('pipelineId');
  return value;
}

function sharedRemoteId(value: unknown): string {
  if (typeof value !== 'string' || !isAddressableSharedPipelineRemoteId(value))
    throw invalidLocator('remoteId');
  return value;
}

export function parseWorkflowChatLocator(value: unknown): WorkflowChatLocator {
  if (!isRecord(value)) throw invalidLocator('workflow chat locator');
  switch (value.kind) {
    case 'user':
      return { kind: 'user', pipelineId: userPipelineId(value.pipelineId) };
    case 'shared':
      return { kind: 'shared', remoteId: sharedRemoteId(value.remoteId) };
    case 'draft':
      return { kind: 'draft', draftKey: opaqueId(value.draftKey, 'draftKey') };
    case 'library':
      return { kind: 'library' };
    case 'bundled':
    case 'curated':
      if (!isWorkflowName(value.pipelineId)) throw invalidLocator('pipelineId');
      return { kind: value.kind, pipelineId: value.pipelineId };
    case 'project':
      if (!isRelativeWorkflowPath(value.relativePath))
        throw invalidLocator('relativePath');
      return {
        kind: 'project',
        projectId: opaqueId(value.projectId, 'projectId'),
        worktreeId: opaqueId(value.worktreeId, 'worktreeId'),
        relativePath: value.relativePath,
      };
    default:
      throw invalidLocator('workflow chat locator');
  }
}

export type UserPipelineOwnership =
  | 'missing'
  | 'unreadable'
  | { readonly owner: string | undefined };

export interface UserPipelineOwners {
  read(pipelineId: string): UserPipelineOwnership;
  bindUnowned(pipelineId: string, owner: string): boolean;
  confirmDurable(): boolean;
}

export type UserPipelineOwnersLoader = () => Promise<UserPipelineOwners>;

async function loadStoredUserPipelineOwners(): Promise<UserPipelineOwners> {
  const [{ isLocalUserPipeline }, metadata] = await Promise.all([
    import('../pipelines/pipeline-owner-policy'),
    import('../pipelines/pipeline-local-metadata-store'),
  ]);
  const read = (pipelineId: string): UserPipelineOwnership => {
    if (!isLocalUserPipeline(pipelineId)) return 'missing';
    if (!metadata.isPipelineLocalMetadataReadable()) return 'unreadable';
    return {
      owner: metadata.readPipelineLocalMetadata({
        type: 'stored',
        source: 'user',
        value: pipelineId,
      }).owner,
    };
  };
  return {
    read,
    bindUnowned: (pipelineId, owner): boolean => {
      const current = read(pipelineId);
      if (typeof current !== 'object') return false;
      if (current.owner !== undefined) return current.owner === owner;
      metadata.recordUserPipelineOwner(pipelineId, owner);
      const bound = read(pipelineId);
      return typeof bound === 'object' && bound.owner === owner;
    },
    confirmDurable: (): boolean => {
      try {
        metadata.confirmUserPipelineOwnersDurable();
        return true;
      } catch {
        return false;
      }
    },
  };
}

const provisionalScopes = new Map<string, Promise<boolean>>();

export async function locateWorkflowAssistantChat(
  owner: WorkspaceContext,
  chatId: string,
  stillSelected: () => void,
  registry: WorkflowChatRegistry = getWorkflowChatRegistry(),
): Promise<{ scopeId: string; locator: WorkflowChatLocator } | null> {
  const { readSessionChatScope } =
    await import('../services/session-chat-scope-reads');
  const scopes = await registry.listActiveWorkflowScopes(owner);
  let match: { scopeId: string; locator: WorkflowChatLocator } | null = null;
  for (const scope of scopes) {
    if (!scope.locator) continue;
    stillSelected();
    await assertWorkflowChatScopeAccess(
      PIPELINE_EDITOR_PROJECT_ID,
      scope.scopeId,
    );
    const { tabsFile } = await readSessionChatScope(
      PIPELINE_EDITOR_PROJECT_ID,
      scope.scopeId,
      { askOnce: true },
    );
    if (!tabsFile.tabs.some((tab) => tab.id === chatId && tab.kind !== 'file'))
      continue;
    if (match) return null;
    match = { scopeId: scope.scopeId, locator: scope.locator };
  }
  if (match)
    await assertWorkflowChatScopeAccess(
      PIPELINE_EDITOR_PROJECT_ID,
      match.scopeId,
    );
  stillSelected();
  return match;
}

export async function resolveWorkflowChatScopeForRenderer(
  value: unknown,
  registry: WorkflowChatRegistry = getWorkflowChatRegistry(),
  loadUserPipelines: UserPipelineOwnersLoader = loadStoredUserPipelineOwners,
  migrateLibraryArchive?: (owner: WorkspaceContext) => Promise<void>,
): Promise<ResolveWorkflowChatScopeResult> {
  const rawLocator = isRecord(value) ? value.locator : undefined;
  const archiveRequested =
    isRecord(rawLocator) && rawLocator.kind === 'legacy_archive';
  const chatId =
    isRecord(rawLocator) && rawLocator.kind === 'chat'
      ? opaqueId(rawLocator.chatId, 'chatId')
      : undefined;
  const locator =
    chatId === undefined && !archiveRequested
      ? parseWorkflowChatLocator(rawLocator)
      : undefined;
  const expectedOwner = isRecord(value) ? value.expectedOwner : undefined;
  if (expectedOwner !== undefined && typeof expectedOwner !== 'string')
    throw invalidLocator('expectedOwner');
  const owner = selectedWorkflowOwnerNow();
  const revision = selectedWorkflowSelectionRevisionNow();
  if (!owner) throw new WorkflowChatScopeOwnerChangedError();
  const ownerKey = serializeWorkspaceContext(owner);
  if (expectedOwner !== undefined && expectedOwner !== ownerKey)
    throw new WorkflowChatScopeOwnerChangedError();
  const stillSelected = (): void => {
    const now = selectedWorkflowOwnerNow();
    if (
      !now ||
      !isSameWorkspaceContext(now, owner) ||
      selectedWorkflowSelectionRevisionNow() !== revision
    )
      throw new WorkflowChatScopeOwnerChangedError();
  };
  if (chatId !== undefined) {
    const match = await locateWorkflowAssistantChat(
      owner,
      chatId,
      stillSelected,
      registry,
    );
    if (!match) throw new WorkflowChatScopeAccessError();
    let workflowLocator = match.locator;
    if (workflowLocator.kind === 'draft') {
      const draft = await registry.getDraftWorkflowState(
        workflowLocator.draftKey,
        owner,
      );
      if (draft.kind !== 'none') {
        const {
          INTERRUPTED_DRAFT_SAVE_MESSAGE,
          resolveStagedWorkflowEditorId,
        } = await import('./workflow-draft-reconciliation');
        if (draft.scopeId !== match.scopeId)
          throw new WorkflowChatScopeAccessError();
        const pipelineId =
          draft.kind === 'promoted'
            ? draft.promotedDefinitionId
            : await resolveStagedWorkflowEditorId(draft);
        if (!pipelineId)
          throw new WorkflowDraftReconciliationError(
            INTERRUPTED_DRAFT_SAVE_MESSAGE,
          );
        workflowLocator = { kind: 'user', pipelineId };
      }
      await assertWorkflowChatScopeAccess(
        PIPELINE_EDITOR_PROJECT_ID,
        match.scopeId,
      );
    }
    stillSelected();
    return {
      scopeId: match.scopeId,
      workflowLocator,
      ...(revision === null ? {} : { selectionRevision: revision }),
    };
  }
  if (archiveRequested) {
    try {
      await migrateLibraryArchive?.(owner);
    } catch (error) {
      stillSelected();
      const existing = await registry.getLegacyWorkflowArchiveScope(owner);
      stillSelected();
      if (!existing) throw error;
      return {
        scopeId: existing.scopeId,
        archiveMigrationFailed: workflowLibraryArchiveFailure(error),
        ...(revision === null ? {} : { selectionRevision: revision }),
      };
    }
    stillSelected();
    const archive = await registry.getLegacyWorkflowArchiveScope(owner);
    stillSelected();
    if (!archive) return { scopeId: '', archiveMissing: true };
    return {
      scopeId: archive.scopeId,
      ...(revision === null ? {} : { selectionRevision: revision }),
    };
  }
  if (!locator) throw invalidLocator('locator');
  if (locator.kind === 'library') throw new WorkflowChatScopeAccessError();
  let userPipelines: UserPipelineOwners | undefined;
  let unownedPipeline = false;
  const readUserPipeline = (
    owners: UserPipelineOwners,
    id: string,
  ): { readonly owner: string | undefined } => {
    stillSelected();
    const stored = owners.read(id);
    if (
      typeof stored !== 'object' ||
      (stored.owner !== undefined && stored.owner !== ownerKey)
    )
      throw new WorkflowChatScopeAccessError();
    return stored;
  };
  if (locator.kind === 'user') {
    userPipelines = await loadUserPipelines();
    const stored = readUserPipeline(userPipelines, locator.pipelineId);
    unownedPipeline = stored.owner === undefined;
  }

  const options = {
    admit: stillSelected,
    replaceOtherOwner: locator.kind === 'user',
  };
  const resolveUserScope = async (
    userLocator: Extract<WorkflowChatLocator, { kind: 'user' }>,
    owners: UserPipelineOwners,
  ): Promise<ResolvedWorkflowChatScope> => {
    const resolveUnderGuard = (): Promise<ResolvedWorkflowChatScope | null> =>
      withPipelineScheduleGuard(userLocator.pipelineId, async () => {
        const { findWorkflowDraftChatKeyForSavedId } =
          await import('./workflow-draft-reconciliation');
        stillSelected();
        const draftKey = await findWorkflowDraftChatKeyForSavedId(
          userLocator.pipelineId,
          owner,
          registry,
        );
        stillSelected();
        if (draftKey !== null) {
          const original = await registry.getActiveDraftScope(draftKey, owner);
          if (!original) throw new WorkflowChatScopeAccessError();
          return { ...original, created: false };
        }
        if (isPipelineDefinitionClaimed(userLocator.pipelineId)) return null;
        return registry.resolveOrCreateWorkflowChatScope(
          userLocator,
          owner,
          options,
        );
      });
    const first = await resolveUnderGuard();
    if (first !== null) return first;
    const recovery = await whenPipelineDefinitionRecovered(
      userLocator.pipelineId,
    );
    readUserPipeline(owners, userLocator.pipelineId);
    if (recovery !== 'ready') throw new WorkflowChatScopeAccessError();
    const settled = await resolveUnderGuard();
    if (settled === null) throw new WorkflowChatScopeAccessError();
    return settled;
  };
  const scope =
    locator.kind === 'user' && userPipelines !== undefined
      ? await resolveUserScope(locator, userPipelines)
      : await registry.resolveOrCreateWorkflowChatScope(
          locator,
          owner,
          options,
        );

  let settle: (kept: boolean) => void = (): void => undefined;
  if (scope.created) {
    provisionalScopes.set(
      scope.scopeId,
      new Promise<boolean>((resolve) => {
        settle = resolve;
      }),
    );
  } else {
    const pending = provisionalScopes.get(scope.scopeId);
    if (pending && !(await pending)) {
      if (provisionalScopes.get(scope.scopeId) === pending) {
        try {
          await registry.retireWorkflowChatScope(scope.scopeId);
          if (provisionalScopes.get(scope.scopeId) === pending)
            provisionalScopes.delete(scope.scopeId);
        } catch {}
      }
      throw new WorkflowChatScopeOwnerChangedError();
    }
  }
  let bindRefused = false;
  try {
    stillSelected();
    await assertWorkflowChatScopeAccess(
      PIPELINE_EDITOR_PROJECT_ID,
      scope.scopeId,
    );
    stillSelected();
    if (userPipelines && locator.kind === 'user') {
      const now = userPipelines.read(locator.pipelineId);
      if (
        typeof now !== 'object' ||
        (now.owner !== undefined && now.owner !== ownerKey) ||
        (unownedPipeline &&
          !userPipelines.bindUnowned(locator.pipelineId, ownerKey)) ||
        !userPipelines.confirmDurable()
      ) {
        bindRefused = true;
        throw new WorkflowChatScopeAccessError();
      }
    }
  } catch (error) {
    if (scope.created) {
      settle(false);
      try {
        await registry.retireWorkflowChatScope(scope.scopeId);
        provisionalScopes.delete(scope.scopeId);
      } catch {}
    }
    if (error instanceof WorkflowChatScopeAccessError && !bindRefused)
      throw new WorkflowChatScopeOwnerChangedError();
    throw error;
  }
  if (scope.created) {
    settle(true);
    provisionalScopes.delete(scope.scopeId);
  }
  return {
    scopeId: scope.scopeId,
    ...(revision === null ? {} : { selectionRevision: revision }),
  };
}
