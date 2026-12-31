import {
  CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CoreWorkspaceSourceChangesApplyParams,
  type CoreWorkspaceSourceChangesApplyResult,
  type CoreWorkspaceTypeConvertParams,
  type CoreWorkspaceTypeConvertResult,
  type CoreWorktreeBranchRenameParams,
  type CoreWorktreeBranchRenameResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  CanopyDispatcherInstructionHandlerMap,
  CanopyHandlerContext,
} from '../../runtime/types';
import {
  deriveCoreLifecycleOperationId,
  isCoreWorkspaceLifecycleCaller,
} from './lifecycle-commands';
import {
  CoreLifecycleRefusedError,
  toCoreLifecycleWireError,
} from './source-composition-wire-errors';

const {
  'core.workspace.sourceRepo.initialize': sourceRepoInitialize,
  ...HOST_COMMAND_DEFINITIONS
} = CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS;
void sourceRepoInitialize;

export const CORE_SOURCE_COMPOSITION_COMMAND_DEFINITIONS =
  HOST_COMMAND_DEFINITIONS;

type Definitions = typeof CORE_SOURCE_COMPOSITION_COMMAND_DEFINITIONS;
export type CoreSourceCompositionCommandName = Extract<
  keyof Definitions,
  string
>;

export interface CoreSourceCompositionCall {
  readonly caller: CanopyCallerDescriptor;
  readonly idempotencyKey: string;
}

type Input<Params> = Omit<Params, '_meta'>;

export interface CoreSourceCompositionHost {
  convertType(
    input: Input<CoreWorkspaceTypeConvertParams>,
    call: CoreSourceCompositionCall,
  ): Promise<CoreWorkspaceTypeConvertResult>;
  applySourceChanges(
    input: Input<CoreWorkspaceSourceChangesApplyParams>,
    call: CoreSourceCompositionCall,
  ): Promise<CoreWorkspaceSourceChangesApplyResult>;
  promote(
    input: { workspaceId: string; expectedRevision: number; name: string },
    call: CoreSourceCompositionCall,
  ): Promise<{ workspaceId: string }>;
  renameBranch(
    input: Input<CoreWorktreeBranchRenameParams>,
    call: CoreSourceCompositionCall,
  ): Promise<CoreWorktreeBranchRenameResult>;
}

export type CoreSourceCompositionHandlers =
  CanopyDispatcherInstructionHandlerMap<Definitions>;

export const CORE_LIFECYCLE_CALLER_REFUSED_MESSAGE =
  'This change is available only from the desktop app on this machine.';

function assertLifecycleCaller(caller: CanopyCallerDescriptor): void {
  if (isCoreWorkspaceLifecycleCaller(caller)) return;
  throw new CanopyOperationError({
    kind: 'permission_denied',
    message: CORE_LIFECYCLE_CALLER_REFUSED_MESSAGE,
    details: { reason: 'caller-refused' },
    retry: { kind: 'never' },
  });
}

function call(context: CanopyHandlerContext): CoreSourceCompositionCall {
  const key = context.metadata.idempotencyKey;
  if (!key) throw new Error('An idempotency key is required.');
  return { caller: context.caller, idempotencyKey: key };
}

function unredeemable(
  reason: 'option-unavailable' | 'preview-unavailable',
): CoreLifecycleRefusedError {
  return new CoreLifecycleRefusedError(
    reason,
    reason === 'option-unavailable'
      ? 'Combining projects from a composition option is unavailable on this host.'
      : 'Splitting a project from a split preview is unavailable on this host.',
  );
}

function cloudOnly(message: string): CoreLifecycleRefusedError {
  return new CoreLifecycleRefusedError('feature-unavailable', message);
}

async function run<Result>(
  operation: CoreSourceCompositionCommandName,
  context: CanopyHandlerContext,
  command: (call: CoreSourceCompositionCall) => Promise<Result>,
): Promise<Result> {
  assertLifecycleCaller(context.caller);
  try {
    return await command(call(context));
  } catch (error) {
    throw toCoreLifecycleWireError(
      CORE_SOURCE_COMPOSITION_COMMAND_DEFINITIONS[operation],
      operation,
      error,
    );
  }
}

export const CORE_COMPOSITION_REFUSAL_OPERATIONS = [
  'core.workspace.composition.combine',
  'core.workspace.composition.retry',
  'core.workspace.composition.split',
] as const;

export type CoreCompositionRefusalOperation =
  (typeof CORE_COMPOSITION_REFUSAL_OPERATIONS)[number];

export type CoreCompositionRefusalHandlers = Pick<
  CoreSourceCompositionHandlers,
  CoreCompositionRefusalOperation
>;

export function createCoreCompositionRefusalHandlers(): CoreCompositionRefusalHandlers {
  return {
    'core.workspace.composition.combine': (params, context) =>
      run('core.workspace.composition.combine', context, () =>
        Promise.reject(
          'optionId' in params
            ? unredeemable('option-unavailable')
            : cloudOnly(
                'Adding projects to a worktree is unavailable on this host.',
              ),
        ),
      ),
    'core.workspace.composition.retry': (_params, context) =>
      run('core.workspace.composition.retry', context, () =>
        Promise.reject(
          cloudOnly('Retrying a combine is unavailable on this host.'),
        ),
      ),
    'core.workspace.composition.split': (_params, context) =>
      run('core.workspace.composition.split', context, () =>
        Promise.reject(unredeemable('preview-unavailable')),
      ),
  };
}

export function createCoreSourceCompositionHandlers(
  host: CoreSourceCompositionHost,
): CoreSourceCompositionHandlers {
  return {
    ...createCoreCompositionRefusalHandlers(),
    'core.workspace.type.convert': (params, context) =>
      run('core.workspace.type.convert', context, (wire) =>
        host.convertType(params, wire),
      ),
    'core.workspace.sourceChanges.apply': (params, context) =>
      run('core.workspace.sourceChanges.apply', context, (wire) =>
        host.applySourceChanges(params, wire),
      ),
    'core.workspace.composition.promote': (params, context) =>
      run('core.workspace.composition.promote', context, async (wire) => {
        const { workspaceId } = await host.promote(
          {
            workspaceId: params.workspaceId,
            expectedRevision: params.expectedRevision,
            name: params.name,
          },
          wire,
        );
        return {
          workspaceId,
          operation: {
            operationId: deriveCoreLifecycleOperationId(
              wire.caller.principalId,
              'core.workspace.composition.promote',
              wire.idempotencyKey,
            ),
            state: 'succeeded' as const,
          },
        };
      }),
    'core.worktree.branch.rename': (params, context) =>
      run('core.worktree.branch.rename', context, (wire) =>
        host.renameBranch(params, wire),
      ),
  };
}
