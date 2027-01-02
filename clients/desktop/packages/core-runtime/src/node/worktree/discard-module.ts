import { isDefaultCoworkWorkspaceId } from '@canopy/protocol/ui-labels';
import { isValidId } from '../identifiers';
import {
  assertDesktopDeleteOptions,
  deriveCoreLifecycleOperationId,
} from '../workspace/lifecycle-commands';
import { RemovalHostSessions } from './removal-host-session';
import {
  CORE_WORKTREE_DISCARD_DESCRIBE_INSTRUCTION_DEFINITIONS,
  CORE_WORKTREE_DISCARD_EXECUTE_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_REMOVAL_HOST_INSTRUCTIONS,
  type WorkspaceRemovalTarget,
  type CoreWorkspaceDeleteParams,
  type CoreWorkspaceDeleteResult,
  type CoreWorkspaceDeleteDiscardDescribeParams,
  type CoreWorkspaceDeleteDiscardDescribeResult,
  type CoreWorktreeDiscardDescribeParams,
  type CoreWorktreeDiscardDescribeResult,
  type CoreWorktreeDiscardParams,
  type CoreWorktreeDiscardResult,
} from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '../../index';

export const CORE_WORKTREE_DISCARD_DESCRIBE_OPERATIONS = [
  'core.worktree.discard.describe',
  'core.workspace.delete.discard.describe',
] as const;

export const CORE_WORKTREE_DISCARD_EXECUTE_OPERATIONS = [
  'core.worktree.discard',
] as const;

export interface CoreWorktreeDiscardDescribeHost {
  describeWorktreeDiscard(
    params: CoreWorktreeDiscardDescribeParams,
    context: CanopyHandlerContext,
  ): Promise<CoreWorktreeDiscardDescribeResult>;
  describeProjectDeletionDiscard(
    params: CoreWorkspaceDeleteDiscardDescribeParams,
    context: CanopyHandlerContext,
  ): Promise<CoreWorkspaceDeleteDiscardDescribeResult>;
}

export interface CoreWorktreeDiscardExecuteHost {
  discardWorktree(
    params: CoreWorktreeDiscardParams,
    context: CanopyHandlerContext,
    execute: () => Promise<CoreWorktreeDiscardResult>,
  ): Promise<CoreWorktreeDiscardResult>;
  assertWorkspaceRemovable?(workspaceId: string): Promise<void>;
}

export function createCoreWorktreeDiscardDescribeModule(
  host: CoreWorktreeDiscardDescribeHost,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.worktree.discard.describe',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_WORKTREE_DISCARD_DESCRIBE_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.worktree.discard.describe': (params, context) =>
          host.describeWorktreeDiscard(params, context),
        'core.workspace.delete.discard.describe': (params, context) =>
          host.describeProjectDeletionDiscard(params, context),
      },
      streams: {},
    },
  });
}

type Deletion = Extract<WorkspaceRemovalTarget, { kind: 'delete' }>;

export async function runWorkspaceRemovalSteps(
  target: Pick<Deletion, 'userDeletion' | 'projectKind'>,
  step: (kind: 'fence' | 'archive' | 'remove') => Promise<unknown>,
): Promise<void> {
  await step('fence');
  if (target.userDeletion && target.projectKind !== 'other')
    await step('archive');
  await step('remove');
}

async function deleteWorkspace(
  sessions: RemovalHostSessions,
  host: CoreWorktreeDiscardExecuteHost,
  params: CoreWorkspaceDeleteParams,
  context: CanopyHandlerContext,
): Promise<CoreWorkspaceDeleteResult> {
  const { workspaceId, expectedRevision } = params;
  const key = context.metadata.idempotencyKey;
  if (
    !key ||
    !isValidId(workspaceId) ||
    isDefaultCoworkWorkspaceId(workspaceId)
  )
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      message: 'This project cannot be deleted.',
      retry: { kind: 'never' },
    });
  assertDesktopDeleteOptions(params);
  return sessions.run(
    context,
    { kind: 'delete', workspaceId, expectedRevision, key },
    async (target, step) => {
      if (target.kind !== 'delete')
        throw new Error('Invalid deletion session.');
      await runWorkspaceRemovalSteps(target, async (kind) => {
        await host.assertWorkspaceRemovable?.(workspaceId);
        return step(kind);
      });
      return {
        operationId: deriveCoreLifecycleOperationId(
          context.caller.principalId,
          'core.workspace.delete',
          key,
        ),
        kind: 'core.workspace.delete',
        status: 'completed',
      };
    },
  );
}

export function createCoreWorktreeDiscardExecuteModule(
  host: CoreWorktreeDiscardExecuteHost,
): RuntimeModule {
  const sessions = new RemovalHostSessions();
  return defineRuntimeModule({
    name: 'core.worktree.discard.execute',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        ...CORE_WORKTREE_DISCARD_EXECUTE_INSTRUCTION_DEFINITIONS,
        ...CORE_WORKSPACE_REMOVAL_HOST_INSTRUCTIONS,
        'core.workspace.delete':
          CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS[
            'core.workspace.delete'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.worktree.discard': (params, context) =>
          sessions.run(
            context,
            {
              kind: 'discard',
              workspaceId: params.workspaceId,
              worktreeId: params.worktreeId,
              confirmation: params.confirmation,
              retainedArchives: params.retainedArchives === true,
            },
            (_, step) =>
              host.discardWorktree(params, context, async () => {
                const reply = await step('discard');
                if (reply.step !== 'discard')
                  throw new Error('Invalid discard reply.');
                return reply.result;
              }),
          ),
        'core.workspace.removal.hostStep': (params, context) =>
          sessions.exchange(params, context),
        'core.workspace.delete': (params, context) =>
          deleteWorkspace(sessions, host, params, context),
      },
      streams: {},
    },
  });
}
