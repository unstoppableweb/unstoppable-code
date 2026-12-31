import type { HookAction } from '@canopy/desktop-shared/hooks';
import {
  getHookTriggerDisplayName,
  type HookSourceInfoRequest,
  type HookSourceInfoResponse,
} from '@canopy/desktop-shared/types';
import {
  CORE_INITIATED_WORK_SOURCE_GRANTS,
  type CanopyCallerDescriptor,
  type CoreHookAction,
  type CoreHookSourceLayer,
  type CoreHookSourceTarget,
} from '@canopy/protocol/canopy-core';
import {
  effectiveHookSourceActions,
  type HookSourceLayer,
} from '@canopy/core-runtime/node/initiated-work/hook-sources';
import { labelHookSourceLayers } from '../lib/hook-resolver';
import { validateId } from '../lib/validation';
import { isStoredHookAction } from '../lib/workspace-persistence';
import { captureHookSourceProjection } from './core-initiated-work-source-adapter';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import type { DesktopCanopyDispatcher } from './desktop-runtime';
import { preserveRuntimeCauseError } from './runtime-cause-error';

export type HookSourceDispatcher = Pick<DesktopCanopyDispatcher, 'query'>;

export const HOOK_SOURCE_HOST_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-hook-sources',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [CORE_INITIATED_WORK_SOURCE_GRANTS.read],
};

function hookSourceReadCaller(
  caller: CanopyCallerDescriptor,
): CanopyCallerDescriptor {
  return { ...caller, grants: [CORE_INITIATED_WORK_SOURCE_GRANTS.read] };
}

function hostHookAction(action: CoreHookAction): HookAction {
  if (!isStoredHookAction(action))
    throw new Error('A hook source action is not a stored hook action.');
  return action;
}

export function hostHookSourceLayers(
  layers: readonly CoreHookSourceLayer[],
): HookSourceLayer<HookAction>[] {
  return layers.map((layer) => ({
    sourceKey: layer.sourceKey,
    status: layer.status,
    actions: layer.actions === null ? null : layer.actions.map(hostHookAction),
  }));
}

function worktreeField(worktreeId: unknown): { worktreeId?: string } {
  return typeof worktreeId === 'string' && worktreeId.length > 0
    ? { worktreeId }
    : {};
}

export function hookSourceTarget(
  request: HookSourceInfoRequest,
): CoreHookSourceTarget {
  if (request.target === 'project') {
    validateId(request.projectId, 'projectId');
    return {
      kind: 'project',
      workspaceId: request.projectId,
      ...worktreeField(request.worktreeId),
    };
  }
  validateId(request.workspaceId, 'workspaceId');
  if (request.target === 'workspace-root') {
    return {
      kind: 'workspace-root',
      workspaceId: request.workspaceId,
      ...worktreeField(request.worktreeId),
    };
  }
  return {
    kind: 'workspace-repo',
    workspaceId: request.workspaceId,
    repoId: request.repoId,
    ...worktreeField(request.worktreeId),
  };
}

export async function getHookSourceInfoThroughCore(
  dispatcher: HookSourceDispatcher,
  caller: CanopyCallerDescriptor,
  request: HookSourceInfoRequest,
): Promise<HookSourceInfoResponse> {
  const target = hookSourceTarget(request);
  const triggerName = request.triggerName;
  const { result, projection } = await captureHookSourceProjection(() =>
    preserveRuntimeCauseError(
      dispatcher.query(
        'core.initiatedWork.source.get',
        { sourceKind: 'hook', target, triggerName },
        { caller: hookSourceReadCaller(caller) },
      ),
    ),
  );
  const layers = projection.layers ?? hostHookSourceLayers(result.layers);
  return {
    triggerName,
    triggerDisplayName: getHookTriggerDisplayName(triggerName),
    effectiveActions: effectiveHookSourceActions(layers),
    layers: labelHookSourceLayers(layers),
  };
}
