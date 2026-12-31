import {
  CORE_WORKTREE_DISCARD_DESCRIBE_INSTRUCTION_DEFINITIONS,
  CORE_WORKTREE_DISCARD_EXECUTE_INSTRUCTION_DEFINITIONS,
  type CoreWorkspaceDeleteDiscardDescribeParams,
  type CoreWorkspaceDeleteDiscardDescribeResult,
  type CoreWorktreeDiscardDescribeParams,
  type CoreWorktreeDiscardDescribeResult,
  type CoreWorktreeDiscardParams,
  type CoreWorktreeDiscardResult,
} from '@canopy/protocol/canopy-core';
import {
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
  ): Promise<CoreWorktreeDiscardResult>;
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

export function createCoreWorktreeDiscardExecuteModule(
  host: CoreWorktreeDiscardExecuteHost,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.worktree.discard.execute',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_WORKTREE_DISCARD_EXECUTE_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.worktree.discard': (params, context) =>
          host.discardWorktree(params, context),
      },
      streams: {},
    },
  });
}
