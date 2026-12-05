// The renderer's call to resolve the open workflow's or draft's assistant
// chat scope (workflow assistant history plan, phase 01g1). The scope is the
// one pinned to the owner selected when the call starts, created on first
// use; a call that spans an owner switch is refused rather than answered
// with a scope the window may no longer show.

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
  type WorkflowChatRegistry,
} from './workflow-chat-registry';
import {
  assertWorkflowChatScopeAccess,
  isSameWorkspaceContext,
  selectedWorkflowOwnerNow,
  selectedWorkflowSelectionRevisionNow,
  WorkflowChatScopeAccessError,
} from './workflow-scope-access';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';

/** A resolution that spanned an owner switch, or ran with none selected. */
export class WorkflowChatScopeOwnerChangedError extends Error {
  override readonly name = 'WorkflowChatScopeOwnerChangedError';
  constructor() {
    super("Another owner was selected while this workflow's chat opened.");
    classifyError(this, 'external.state_changed');
  }
}

const MAX_NAME_LENGTH = 512;

/** A catalog or project workflow name: checked by shape, never `validateId`. */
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
    // A drive-qualified path (`C:/…`) is absolute on Windows.
    win32.isAbsolute(value)
  )
    return false;
  // One spelling per path: no empty, `.` or `..` segments, so equivalent
  // paths never key separate scopes.
  return value
    .split('/')
    .every((part) => part !== '' && part !== '.' && part !== '..');
}

const MAX_ID_LENGTH = 128;

/** A malformed locator is the renderer's input error, not a failure. */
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

/** The user pipeline store's own id contract (`definitions-store.ts`). */
const USER_PIPELINE_ID = /^[A-Za-z0-9_-]+$/;

function userPipelineId(value: unknown): string {
  // The store sets no length limit, so neither does this.
  if (typeof value !== 'string' || !USER_PIPELINE_ID.test(value))
    throw invalidLocator('pipelineId');
  return value;
}

function sharedRemoteId(value: unknown): string {
  if (typeof value !== 'string' || !isAddressableSharedPipelineRemoteId(value))
    throw invalidLocator('remoteId');
  return value;
}

/** The locator a renderer sent, or a thrown error naming what is wrong. */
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

/**
 * What the local pipeline metadata says of a user pipeline's owner:
 * `missing` when no local user pipeline has the id, `unreadable` when its
 * owner cannot be read, else its stored owner (`serializeWorkspaceContext`
 * form), `undefined` for a legacy pipeline with none yet.
 */
export type UserPipelineOwnership =
  | 'missing'
  | 'unreadable'
  | { readonly owner: string | undefined };

/** Reads and binds user pipeline owners synchronously, once loaded. */
export interface UserPipelineOwners {
  read(pipelineId: string): UserPipelineOwnership;
  /**
   * Binds a legacy pipeline with no owner to `owner`, as its first use does
   * elsewhere (`getUserPipelineOwner`). True when the pipeline is now
   * `owner`'s, false when another owner holds it or it can't be read.
   */
  bindUnowned(pipelineId: string, owner: string): boolean;
  /** Whether the stored owners read so far have reached disk. */
  confirmDurable(): boolean;
}

/** Loads the pipeline stores, so every later read and bind is synchronous. */
export type UserPipelineOwnersLoader = () => Promise<UserPipelineOwners>;

async function loadStoredUserPipelineOwners(): Promise<UserPipelineOwners> {
  // Deferred: the pipeline stores are not needed until a user pipeline opens.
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

/**
 * Scopes a call minted and has not finished checking, with whether they were
 * kept. Another call that resolves one waits, and gets nothing if it was
 * withdrawn. A withdrawn scope stays listed until its retirement is written,
 * and for the life of the process if that fails.
 */
const provisionalScopes = new Map<string, Promise<boolean>>();

/**
 * The scope of the workflow or draft a renderer request names, for the owner
 * selected when the request starts (read synchronously, so a switch still
 * queued can't stand in for it). A person's own workflow has one scope
 * whoever opens it, so it is resolved only for the owner it is stored with,
 * and a legacy one with no owner yet is bound to the owner that opens it. A
 * new scope is minted only while the starting owner is still selected, stays
 * provisional until its checks pass, and is retired again when they fail.
 */
export async function resolveWorkflowChatScopeForRenderer(
  value: unknown,
  registry: WorkflowChatRegistry = getWorkflowChatRegistry(),
  loadUserPipelines: UserPipelineOwnersLoader = loadStoredUserPipelineOwners,
): Promise<ResolveWorkflowChatScopeResult> {
  const locator = parseWorkflowChatLocator(
    isRecord(value) ? value.locator : undefined,
  );
  const expectedOwner = isRecord(value) ? value.expectedOwner : undefined;
  if (expectedOwner !== undefined && typeof expectedOwner !== 'string')
    throw invalidLocator('expectedOwner');
  const owner = selectedWorkflowOwnerNow();
  const revision = selectedWorkflowSelectionRevisionNow();
  if (!owner) throw new WorkflowChatScopeOwnerChangedError();
  const ownerKey = serializeWorkspaceContext(owner);
  // A request made for another owner than the one selected now (its window
  // had not yet seen a switch, or it waited before sending) is refused
  // before anything is read or bound (phase 01g2).
  if (expectedOwner !== undefined && expectedOwner !== ownerKey)
    throw new WorkflowChatScopeOwnerChangedError();
  // The same owner by the same selection: a switch away and back fails too.
  const stillSelected = (): void => {
    const now = selectedWorkflowOwnerNow();
    if (
      !now ||
      !isSameWorkspaceContext(now, owner) ||
      selectedWorkflowSelectionRevisionNow() !== revision
    )
      throw new WorkflowChatScopeOwnerChangedError();
  };
  let userPipelines: UserPipelineOwners | undefined;
  let unownedPipeline = false;
  if (locator.kind === 'user') {
    userPipelines = await loadUserPipelines();
    stillSelected();
    const stored = userPipelines.read(locator.pipelineId);
    // Unknown, unreadable or another owner's: nothing is pinned.
    if (
      typeof stored !== 'object' ||
      (stored.owner !== undefined && stored.owner !== ownerKey)
    )
      throw new WorkflowChatScopeAccessError();
    unownedPipeline = stored.owner === undefined;
  }

  // The pipeline is this owner's, so a user scope pinned to another owner is
  // a stale one from before the pipeline was bound: it is replaced in the
  // same write that finds it.
  const scope = await registry.resolveOrCreateWorkflowChatScope(
    locator,
    owner,
    { admit: stillSelected, replaceOtherOwner: locator.kind === 'user' },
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
      // Withdrawn, and still active when this call found it: its retirement
      // is pending or failed, so try it again before refusing.
      if (provisionalScopes.get(scope.scopeId) === pending) {
        try {
          await registry.retireWorkflowChatScope(scope.scopeId);
          if (provisionalScopes.get(scope.scopeId) === pending)
            provisionalScopes.delete(scope.scopeId);
        } catch {
          // Still withdrawn: the next call that finds it tries again.
        }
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
    // No await from this check to the binding write.
    stillSelected();
    if (userPipelines && locator.kind === 'user') {
      const now = userPipelines.read(locator.pipelineId);
      // Deleted, unreadable or bound to another owner meanwhile: the
      // pipeline is not this owner's to open.
      if (
        typeof now !== 'object' ||
        (now.owner !== undefined && now.owner !== ownerKey) ||
        (unownedPipeline &&
          !userPipelines.bindUnowned(locator.pipelineId, ownerKey)) ||
        // The owner the scope relies on must be on disk, including one an
        // earlier call bound whose flush was not confirmed.
        !userPipelines.confirmDurable()
      ) {
        bindRefused = true;
        throw new WorkflowChatScopeAccessError();
      }
    }
  } catch (error) {
    // A scope minted for an owner no longer shown is withdrawn, so the item
    // resolves afresh for whichever owner opens it next. Calls that find it
    // meanwhile are refused until its retirement is written.
    if (scope.created) {
      settle(false);
      try {
        await registry.retireWorkflowChatScope(scope.scopeId);
        provisionalScopes.delete(scope.scopeId);
      } catch {
        // Kept listed as withdrawn: it is never handed out by this process.
      }
    }
    if (error instanceof WorkflowChatScopeAccessError && !bindRefused)
      throw new WorkflowChatScopeOwnerChangedError();
    throw error;
  }
  if (scope.created) {
    settle(true);
    provisionalScopes.delete(scope.scopeId);
  }
  return { scopeId: scope.scopeId };
}
