import {
  composeCanopyInstructionRegistries,
  CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS,
  type CanopyWorkspaceScope,
  type CoreWorkspaceCoworkUpdateParams,
  type CoreWorkspaceCoworkUpdateResult,
  type CoreWorkspaceHooksUpdateParams,
  type CoreWorkspacePluginSelections,
  type CoreWorkspacePluginsUpdateParams,
  type CoreWorkspacePluginsUpdateResult,
  type CoreWorkspaceRetentionUpdateParams,
  type CoreWorkspaceRetentionUpdateResult,
  type CoreWorktreeCommandResult,
  type CoreWorktreeHooksSetPausedParams,
  type CoreWorktreeHooksSetPausedResult,
  type CoreWorktreeReorderParams,
  type CoreWorktreeUpdateParams,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  CanopyDispatcherInstructionHandlerMap,
  CanopyHandlerContext,
} from '../../runtime/types';
import type { CoreWorkspaceMetadataCall } from './metadata-commands';
import { toCoreGuardedWireError } from './guarded-wire-errors';

const GUARDED = CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS;

export const CORE_WORKSPACE_GUARDED_COMMAND_DEFINITIONS =
  composeCanopyInstructionRegistries(
    {
      'core.workspace.hooks.update': GUARDED['core.workspace.hooks.update'],
      'core.workspace.plugins.update': GUARDED['core.workspace.plugins.update'],
      'core.workspace.cowork.update': GUARDED['core.workspace.cowork.update'],
      'core.workspace.retention.update':
        GUARDED['core.workspace.retention.update'],
      'core.worktree.hooks.setPaused': GUARDED['core.worktree.hooks.setPaused'],
      'core.worktree.reorder': GUARDED['core.worktree.reorder'],
    },
    {
      'core.worktree.update':
        CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.worktree.update'],
    },
  );

type Definitions = typeof CORE_WORKSPACE_GUARDED_COMMAND_DEFINITIONS;
export type CoreWorkspaceGuardedCommandName = Extract<
  keyof Definitions,
  string
>;

export type CoreWorkspaceGuardedCall = CoreWorkspaceMetadataCall;

export type CoreWorktreeMetadataPatch = Omit<
  CoreWorktreeUpdateParams['patch'],
  'targetId'
>;

export type CoreWorkspaceHostPluginsChange =
  | Exclude<CoreWorkspacePluginsUpdateParams['change'], { kind: 'setDefaults' }>
  | {
      kind: 'setDefaults';
      defaultPluginSelections: CoreWorkspacePluginSelections;
    };

export interface CoreWorkspaceGuardedHost {
  updateHooks(
    input: Omit<CoreWorkspaceHooksUpdateParams, '_meta'> & {
      hookExecutionContext?: string | null;
    },
    call: CoreWorkspaceGuardedCall,
  ): Promise<void>;
  updatePlugins(
    input: Omit<CoreWorkspacePluginsUpdateParams, '_meta' | 'change'> & {
      change: CoreWorkspaceHostPluginsChange;
      pluginDefaultsPreimage?: string;
      expectedCloudAccountId?: string;
    },
    call: CoreWorkspaceGuardedCall,
  ): Promise<CoreWorkspacePluginsUpdateResult>;
  updateRetention(
    input: Omit<CoreWorkspaceRetentionUpdateParams, '_meta'>,
    call: CoreWorkspaceGuardedCall,
  ): Promise<CoreWorkspaceRetentionUpdateResult>;
  updateCoworkSettings(
    input: Omit<CoreWorkspaceCoworkUpdateParams, '_meta' | 'settings'> & {
      settings: Omit<
        CoreWorkspaceCoworkUpdateParams['settings'],
        'defaultModel'
      > & {
        defaultModel?: string;
      };
      expectedCloudAccountId?: string;
    },
    call: CoreWorkspaceGuardedCall,
  ): Promise<CoreWorkspaceCoworkUpdateResult>;
  updateWorktree(
    input: {
      scope?: CanopyWorkspaceScope;
      worktreeId: string;
      expectedRevision: number;
      patch: CoreWorktreeMetadataPatch;
      expectedCreatedAt?: string;
      worktreeOrder?: readonly string[];
    },
    call: CoreWorkspaceGuardedCall,
  ): Promise<CoreWorktreeCommandResult>;
  reorderWorktree(
    input: Omit<CoreWorktreeReorderParams, '_meta'>,
    call: CoreWorkspaceGuardedCall,
  ): Promise<void>;
  setWorktreeHooksPaused(
    input: Omit<CoreWorktreeHooksSetPausedParams, '_meta'>,
    call: CoreWorkspaceGuardedCall,
  ): Promise<CoreWorktreeHooksSetPausedResult>;
}

function hostPluginsChange(
  change: CoreWorkspacePluginsUpdateParams['change'],
): CoreWorkspaceHostPluginsChange {
  if (change.kind !== 'setDefaults') return change;
  const { defaultPluginSelections, expectedDefaultPluginSelectionsRevision } =
    change;
  const fields = [
    ...(defaultPluginSelections === null ? ['defaultPluginSelections'] : []),
    ...(expectedDefaultPluginSelectionsRevision === undefined
      ? []
      : ['expectedDefaultPluginSelectionsRevision']),
  ];
  if (defaultPluginSelections === null || fields.length > 0)
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message:
        'Clearing the default plugins, or guarding them by their own revision, is unavailable on this host.',
      details: { reason: 'unserved', fields },
      retry: { kind: 'never' },
    });
  return { kind: 'setDefaults', defaultPluginSelections };
}

export type CoreWorkspaceGuardedHandlers =
  CanopyDispatcherInstructionHandlerMap<Definitions>;

function worktreePatch(
  patch: CoreWorktreeUpdateParams['patch'],
): CoreWorktreeMetadataPatch {
  const { targetId, ...fields } = patch;
  if (targetId !== undefined && targetId !== null)
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: "This host can't route a worktree to an execution target.",
      details: { reason: 'target-unavailable' },
      retry: { kind: 'never' },
    });
  if (Object.keys(fields).length === 0)
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'Patch is empty.',
      retry: { kind: 'never' },
    });
  return fields;
}

function revisioned(expectedRevision: number | undefined): {
  expectedRevision?: number;
} {
  return expectedRevision === undefined ? {} : { expectedRevision };
}

function call(context: CanopyHandlerContext): CoreWorkspaceGuardedCall {
  const key = context.metadata.idempotencyKey;
  if (!key) throw new Error('An idempotency key is required.');
  return { caller: context.caller, idempotencyKey: key };
}

export function createCoreWorkspaceGuardedHandlers(
  host: CoreWorkspaceGuardedHost,
  options: {
    readonly coworkUpdateRevision?: number;
  } = {},
): CoreWorkspaceGuardedHandlers {
  const run = async <Result>(
    operation: CoreWorkspaceGuardedCommandName,
    command: () => Promise<Result>,
  ): Promise<Result> => {
    try {
      return await command();
    } catch (error) {
      throw toCoreGuardedWireError(
        CORE_WORKSPACE_GUARDED_COMMAND_DEFINITIONS[operation],
        operation,
        error,
      );
    }
  };
  return {
    'core.workspace.hooks.update': (params, context) =>
      run('core.workspace.hooks.update', async () => {
        await host.updateHooks(
          {
            workspaceId: params.workspaceId,
            ...revisioned(params.expectedRevision),
            change: params.change,
            ...(params._meta.hookExecutionContext !== undefined && {
              hookExecutionContext: params._meta.hookExecutionContext,
            }),
          },
          call(context),
        );
        return {};
      }),
    'core.workspace.plugins.update': (params, context) =>
      run('core.workspace.plugins.update', () =>
        host.updatePlugins(
          {
            workspaceId: params.workspaceId,
            ...revisioned(params.expectedRevision),
            change: hostPluginsChange(params.change),
            ...(params._meta.pluginDefaultsPreimage !== undefined && {
              pluginDefaultsPreimage: params._meta.pluginDefaultsPreimage,
            }),
            ...(params._meta.expectedCloudAccountId !== undefined && {
              expectedCloudAccountId: params._meta.expectedCloudAccountId,
            }),
          },
          call(context),
        ),
      ),
    'core.workspace.cowork.update': (params, context) => {
      if (
        params.revision !== undefined &&
        params.revision > (options.coworkUpdateRevision ?? 1)
      )
        return Promise.reject(
          new CanopyOperationError({
            kind: 'capability_unavailable',
            message: 'This core does not serve this revision.',
            details: { unsupported: ['revision'], reason: 'unserved' },
            retry: {
              kind: 'after_refresh',
              resource: 'core.runtime.manifest.get',
            },
          }),
        );
      return run('core.workspace.cowork.update', () => {
        const { defaultModel, deletionRetentionDays, ...settings } =
          params.settings;
        if (deletionRetentionDays !== undefined)
          throw new CanopyOperationError({
            kind: 'capability_unavailable',
            message: 'Trash retention is unavailable on this host.',
            details: { reason: 'unserved', fields: ['deletionRetentionDays'] },
            retry: { kind: 'never' },
          });
        if (defaultModel === null)
          throw new CanopyOperationError({
            kind: 'capability_unavailable',
            message: 'Clearing the default model is unavailable on this host.',
            details: { reason: 'unserved', fields: ['defaultModel'] },
            retry: { kind: 'never' },
          });
        return host.updateCoworkSettings(
          {
            workspaceId: params.workspaceId,
            ...revisioned(params.expectedRevision),
            settings: {
              ...settings,
              ...(defaultModel !== undefined && { defaultModel }),
            },
            ...(params._meta.expectedCloudAccountId !== undefined && {
              expectedCloudAccountId: params._meta.expectedCloudAccountId,
            }),
          },
          call(context),
        );
      });
    },
    'core.workspace.retention.update': (params, context) =>
      run('core.workspace.retention.update', () =>
        host.updateRetention(
          {
            workspaceId: params.workspaceId,
            ...revisioned(params.expectedRevision),
            patch: params.patch,
          },
          call(context),
        ),
      ),
    'core.worktree.update': (params, context) =>
      run('core.worktree.update', () => {
        const patch = worktreePatch(params.patch);
        return host.updateWorktree(
          {
            ...(params.scope !== undefined && { scope: params.scope }),
            worktreeId: params.worktreeId,
            expectedRevision: params.expectedRevision,
            patch,
            ...(params.expectedCreatedAt !== undefined && {
              expectedCreatedAt: params.expectedCreatedAt,
            }),
            ...(params.worktreeOrder !== undefined && {
              worktreeOrder: params.worktreeOrder,
            }),
          },
          call(context),
        );
      }),
    'core.worktree.reorder': (params, context) =>
      run('core.worktree.reorder', async () => {
        await host.reorderWorktree(
          {
            workspaceId: params.workspaceId,
            activeWorktreeId: params.activeWorktreeId,
            overWorktreeId: params.overWorktreeId,
            ...revisioned(params.expectedRevision),
          },
          call(context),
        );
        return {};
      }),
    'core.worktree.hooks.setPaused': (params, context) =>
      run('core.worktree.hooks.setPaused', () =>
        host.setWorktreeHooksPaused(
          {
            workspaceId: params.workspaceId,
            worktreeId: params.worktreeId,
            ...revisioned(params.expectedRevision),
            change: params.change,
          },
          call(context),
        ),
      ),
  };
}
