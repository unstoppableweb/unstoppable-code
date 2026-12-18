import {
  CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS,
  type CoreWorktreeBranchRenameResult,
} from '@canopy/protocol/canopy-core';
import type { WorkerGitCheckoutScope } from '@canopy/protocol/canopy-core';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol';
import {
  defineRuntimeModule,
  type RuntimeInstructionGuard,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';
import { CoreWorkspaceAddressRefusedError } from '../../workspace/metadata-wire-errors';
import {
  CoreLifecycleRefusedError,
  toCoreLifecycleWireError,
} from '../../workspace/source-composition-wire-errors';
import {
  createW5DaemonMetadataBinding,
  W5_READ_ONLY_SCOPE_MESSAGE,
  W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID,
  type W5DaemonMetadataBinding,
  type W5DaemonMetadataBindingOptions,
} from './daemon-binding';
import { w5DaemonReceiptCaller } from './receipt-caller';

/** The daemon-hosted branch rename operation (CAN-3820). */
export const W5_HOSTED_BRANCH_RENAME_OPERATIONS: readonly string[] = [
  'core.worktree.branch.rename',
];

const INDEX_UNAVAILABLE_MESSAGE =
  "Couldn't update this project because the project list couldn't be read. Try again.";

/** The workspace once in a readable index (CAN-3820; repair, CAN-10303). */
export async function admitW5Workspace(
  binding: W5DaemonMetadataBinding,
  workspaceId: string,
): Promise<void> {
  const { entries, authority, unreadableRowIds } = await binding.index.read();
  if (authority === 'unreadable')
    throw new CoreWorkspaceAddressRefusedError(
      'index-unavailable',
      INDEX_UNAVAILABLE_MESSAGE,
    );
  const readable = entries.filter((entry) => entry.id === workspaceId).length;
  const unreadable = (unreadableRowIds ?? []).filter(
    (id) => id === workspaceId,
  ).length;
  if (readable + unreadable > 1)
    throw new CoreWorkspaceAddressRefusedError(
      'duplicate-workspace',
      `More than one project is stored as ${workspaceId}. Repair the project list and try again.`,
    );
  if (readable === 0 && unreadable > 0)
    throw new CoreWorkspaceAddressRefusedError(
      'index-unavailable',
      INDEX_UNAVAILABLE_MESSAGE,
    );
  if (readable === 0)
    throw new CoreWorkspaceAddressRefusedError(
      'not-found',
      `Project ${workspaceId} not found.`,
    );
}

async function admitWorktree(
  binding: W5DaemonMetadataBinding,
  workspaceId: string,
  worktreeId: string,
): Promise<void> {
  const list = await binding.branchRename.readWorktrees(workspaceId);
  if (
    list.authority === 'unreadable' ||
    (list.authority === 'ok' && !list.complete)
  )
    throw new CoreLifecycleRefusedError(
      'worktrees-unavailable',
      "Couldn't read this project's worktrees. Try again.",
    );
  if (
    list.authority === 'absent' ||
    !list.worktrees.some((row) => row.uuid === worktreeId)
  )
    throw new CoreLifecycleRefusedError(
      'not-found',
      `Worktree ${worktreeId} not found.`,
    );
}

/**
 * A narrow git host for branch rename: renames the current branch of the
 * worktree checkout identified by `scope`. Errors propagate as-is.
 */
export interface W5BranchRenameGitHost {
  rename(
    scope: WorkerGitCheckoutScope,
    name: string,
    context: CanopyHandlerContext,
  ): Promise<void>;
}

export interface W5HostedBranchRenameModuleOptions extends W5DaemonMetadataBindingOptions {
  /**
   * The daemon's instruction guard (the owner's mutation fence). The graph
   * guards only forwarded worker instructions, so this core-plane write runs
   * it itself, when a new key is admitted, and releases it once settled.
   */
  readonly guard?: RuntimeInstructionGuard;
  /** The git branch write host, injected from daemon composition (CAN-3820). */
  readonly branchRenameGit: W5BranchRenameGitHost;
}

const BRANCH_RENAME = 'core.worktree.branch.rename';

/** `core.worktree.branch.rename` on the daemon's W5 host (CAN-3820). */
export function createW5HostedBranchRenameModule(
  options: W5HostedBranchRenameModuleOptions,
): RuntimeModule {
  const binding = createW5DaemonMetadataBinding(options);
  return defineRuntimeModule({
    name: 'core.worktree.branch',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        [BRANCH_RENAME]:
          CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[BRANCH_RENAME],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        [BRANCH_RENAME]: async (
          params,
          context,
        ): Promise<CoreWorktreeBranchRenameResult> => {
          const releases: (() => void)[] = [];
          const definition =
            CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[BRANCH_RENAME];
          try {
            return await binding.branchRename.runKeyedRename(
              BRANCH_RENAME,
              w5DaemonReceiptCaller(context.caller.principalId, 'desktop'),
              params,
              async () => {
                if (
                  params.workspaceId === W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID
                )
                  throw new CoreLifecycleRefusedError(
                    'read-only-scope',
                    W5_READ_ONLY_SCOPE_MESSAGE,
                  );
                await admitW5Workspace(binding, params.workspaceId);
                await admitWorktree(
                  binding,
                  params.workspaceId,
                  params.worktreeId,
                );
                const release = await options.guard?.(
                  BRANCH_RENAME,
                  params,
                  context,
                );
                if (release) releases.push(release);
              },
              async () => {
                // Convert git refusals to lifecycle refusals so they survive
                // the wire (worker codes fail the operation's error schema).
                try {
                  await options.branchRenameGit.rename(
                    {
                      workspaceId: params.workspaceId,
                      worktreeId: params.worktreeId,
                      ...(params.repoId !== undefined && {
                        repoId: params.repoId,
                      }),
                    },
                    params.branchName,
                    context,
                  );
                } catch (error) {
                  if (error instanceof CanopyOperationError) {
                    const { code } = error.payload;
                    if (code === 'worker.git.branch.invalidName')
                      throw new CoreLifecycleRefusedError(
                        'invalid-branch-name',
                        error.payload.message,
                        error,
                      );
                    if (code === 'worker.git.branch.nameUnavailable')
                      throw new CoreLifecycleRefusedError(
                        'branch-unavailable',
                        error.payload.message,
                        error,
                      );
                    if (code === 'worker.git.branch.scopeUnsupported')
                      throw new CoreLifecycleRefusedError(
                        'checkout-unavailable',
                        error.payload.message,
                        error,
                      );
                    if (code === 'worker.git.branch.invalidScope')
                      throw new CoreLifecycleRefusedError(
                        'invalid-request',
                        error.payload.message,
                        error,
                      );
                  }
                  throw error;
                }
              },
              params.repoId === undefined ||
                params.repoId === WORKSPACE_ROOT_REPO_ID,
            );
          } catch (error) {
            let normalized: unknown = error;
            if (error instanceof CanopyOperationError) {
              const { retry, code, ...rest } = error.payload;
              const mappedRetry =
                retry.kind === 'after_refresh' &&
                retry.resource === 'worker.git.branch.list'
                  ? { ...retry, resource: 'core.worktree.get' }
                  : retry.kind === 'same_request'
                    ? { ...retry, kind: 'same_idempotency_key' as const }
                    : retry;
              const withRetry = {
                ...rest,
                retry: mappedRetry,
                ...(code !== undefined && { code }),
              };
              const conformedPayload = definition.error.safeParse(withRetry)
                .success
                ? withRetry
                : { ...rest, retry: mappedRetry };
              if (
                conformedPayload.code !== code ||
                conformedPayload.retry !== retry
              ) {
                normalized = new CanopyOperationError(
                  conformedPayload,
                  error.runtimeCause ?? error,
                );
              }
            }
            throw toCoreLifecycleWireError(
              definition,
              BRANCH_RENAME,
              normalized,
            );
          } finally {
            for (const release of releases) release();
          }
        },
      },
      streams: {},
    },
  });
}
