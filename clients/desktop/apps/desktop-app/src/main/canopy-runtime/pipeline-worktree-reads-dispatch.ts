import { CanopyOperationError } from '@canopy/core-runtime';
import {
  PIPELINE_EXECUTION_GRANTS,
  type CanopyCallerDescriptor,
  type CorePipelineExecutionState,
  type CorePipelineWorktreeExecutionGetParams,
  type CorePipelineWorktreeExecutionListParams,
  type CorePipelineWorktreeExecutionListResult,
  type CorePipelineWorktreeListParams,
  type CorePipelineWorktreeListResult,
} from '@canopy/protocol/canopy-core';
import { isPipelineExecutionNotFound } from '../lib/daemon-pipeline-execution-session-route';
import { getDesktopCanopyRuntime } from './desktop-runtime-access';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

/**
 * Trusted Electron main caller for worktree-scoped pipeline and execution read
 * IPC handlers, admitted by the desktop Canopy dispatcher under
 * `core.pipeline.execution.read` before forwarding to `core-daemon`.
 */
export const PIPELINE_WORKTREE_READ_DESKTOP_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-pipeline-worktree-reads',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [PIPELINE_EXECUTION_GRANTS.read],
};

function isUnservedWorktreePipelineRead(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  return (
    error.payload.code === 'core.pipeline.sourceUnavailable' ||
    error.payload.kind === 'capability_unavailable'
  );
}

export async function listWorktreePipelinesThroughCore(
  params: CorePipelineWorktreeListParams,
): Promise<
  | { readonly served: true; readonly data: CorePipelineWorktreeListResult }
  | { readonly served: false }
> {
  try {
    const data = await getDesktopCanopyRuntime().query(
      'core.pipeline.worktree.list',
      params,
      { caller: PIPELINE_WORKTREE_READ_DESKTOP_CALLER },
    );
    return { served: true, data };
  } catch (error) {
    if (isUnservedWorktreePipelineRead(error)) {
      return { served: false };
    }
    throw error;
  }
}

export async function listWorktreePipelineExecutionsThroughCore(
  params: CorePipelineWorktreeExecutionListParams,
): Promise<
  | {
      readonly served: true;
      readonly data: CorePipelineWorktreeExecutionListResult;
    }
  | { readonly served: false }
> {
  try {
    const data = await getDesktopCanopyRuntime().query(
      'core.pipeline.worktree.execution.list',
      params,
      { caller: PIPELINE_WORKTREE_READ_DESKTOP_CALLER },
    );
    return { served: true, data };
  } catch (error) {
    if (isUnservedWorktreePipelineRead(error)) {
      return { served: false };
    }
    throw error;
  }
}

export async function getWorktreePipelineExecutionThroughCore(
  params: CorePipelineWorktreeExecutionGetParams,
): Promise<
  | {
      readonly served: true;
      readonly state: CorePipelineExecutionState | null;
    }
  | { readonly served: false }
> {
  try {
    const data = await getDesktopCanopyRuntime().query(
      'core.pipeline.worktree.execution.get',
      params,
      { caller: PIPELINE_WORKTREE_READ_DESKTOP_CALLER },
    );
    return { served: true, state: data.execution };
  } catch (error) {
    if (isPipelineExecutionNotFound(error)) {
      return { served: true, state: null };
    }
    if (isUnservedWorktreePipelineRead(error)) {
      return { served: false };
    }
    throw error;
  }
}
