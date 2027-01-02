import {
  WORKER_GIT_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyRequestMetadata,
  type CoreWorktreeCreateParams,
} from '@canopy/protocol/canopy-core';

export const WORKTREE_SETUP_CALLER = {
  principalId: 'core-daemon-worktree-setup',
  clientInstanceId: 'core-daemon:worktree-setup',
  interfaceKind: 'daemon',
} as const;

export const PIPELINE_NO_APP_CALLER = {
  principalId: 'core-daemon-pipelines',
  clientInstanceId: 'core-daemon:pipeline-no-app-owner',
  interfaceKind: 'desktop',
} as const;

const INTERNAL_CALLERS = [
  WORKTREE_SETUP_CALLER,
  PIPELINE_NO_APP_CALLER,
] as const;

export function isInternalWorktreeCreate(
  caller: CanopyCallerDescriptor,
): boolean {
  return INTERNAL_CALLERS.some(
    (identity) =>
      identity.principalId === caller.principalId &&
      identity.clientInstanceId === caller.clientInstanceId &&
      identity.interfaceKind === caller.interfaceKind,
  );
}

export function internalWorktreeCreateCall(
  caller: (typeof INTERNAL_CALLERS)[number] & { readonly authorityId: string },
  worktree: Omit<CoreWorktreeCreateParams, '_meta'>,
  idempotencyKey: string,
): {
  readonly params: CoreWorktreeCreateParams;
  readonly options: {
    readonly caller: CanopyCallerDescriptor;
    readonly metadata: CanopyRequestMetadata;
  };
} {
  const metadata = { idempotencyKey };
  return {
    params: { ...worktree, _meta: metadata },
    options: {
      caller: {
        ...caller,
        grants: ['core.worktree.write', WORKER_GIT_GRANTS.worktreeWrite],
      },
      metadata,
    },
  };
}
