import {
  composeCanopyInstructionRegistries,
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_METADATA_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CoreWorkspacePrivateMemoryUpdateResult,
  type CoreWorkspaceRepositoryAddParams,
  type CoreWorkspaceRepositoryAddResult,
  type CoreWorkspaceRepositoryRemoveResult,
  type CoreWorkspaceScriptsChange,
  type CoreWorkspaceUpdateParams,
  type CoreWorkspaceUpdateResult,
} from '@canopy/protocol/canopy-core';
import {
  normalizeWorkspacePlanDetection,
  type WorkspacePlanDetectionConfig,
} from '@canopy/protocol/plan-detection';
import {
  isScriptDefinition,
  type ScriptInputMap,
  type ScriptValue,
} from '@canopy/protocol/scripts';
import { isProjectStartPage } from '@canopy/protocol/start-page';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  CanopyDispatcherInstructionHandlerMap,
  CanopyHandlerContext,
} from '../../runtime/types';
import {
  WorkspaceMetadataRefusedError,
  type WorkspaceMetadataPatch,
  type WorkspaceStartPageChange,
} from '../w5/workspace-metadata/metadata';
import {
  ScriptHookSettingsRefusedError,
  type WorkspaceScriptsChange,
} from '../w5/workspace-metadata/settings';
import { toCoreWorkspaceMetadataWireError } from './metadata-wire-errors';

export const CORE_WORKSPACE_METADATA_COMMAND_DEFINITIONS =
  composeCanopyInstructionRegistries(
    {
      'core.workspace.update':
        CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.workspace.update'],
    },
    CORE_WORKSPACE_METADATA_INSTRUCTION_DEFINITIONS,
  );

type Definitions = typeof CORE_WORKSPACE_METADATA_COMMAND_DEFINITIONS;
export type CoreWorkspaceMetadataCommandName = Extract<
  keyof Definitions,
  string
>;

export interface CoreWorkspaceMetadataCall {
  readonly caller: CanopyCallerDescriptor;
  readonly idempotencyKey: string;
}

export type CoreWorkspaceMetadataReorderInput = {
  expectedRevision?: number;
} & (
  | {
      visibleWorkspaceIds: readonly string[];
      activeWorkspaceId: string;
      overWorkspaceId: string;
    }
  | { workspaceOrder: readonly string[] }
);

interface Revisioned {
  workspaceId: string;
  expectedRevision?: number;
}

export interface CoreWorkspaceMetadataHost {
  update(
    input: Revisioned & {
      patch: WorkspaceMetadataPatch<string>;
      requireKind?: 'cowork';
    },
    call: CoreWorkspaceMetadataCall,
  ): Promise<CoreWorkspaceUpdateResult>;
  reorder(
    input: CoreWorkspaceMetadataReorderInput,
    call: CoreWorkspaceMetadataCall,
  ): Promise<void>;
  updateScripts(
    input: Revisioned & { change: WorkspaceScriptsChange },
    call: CoreWorkspaceMetadataCall,
  ): Promise<void>;
  updatePlanDetection(
    input: Revisioned & { planDetection: WorkspacePlanDetectionConfig },
    call: CoreWorkspaceMetadataCall,
  ): Promise<void>;
  updatePrivateMemory(
    input: Revisioned & { privateMemory: boolean },
    call: CoreWorkspaceMetadataCall,
  ): Promise<CoreWorkspacePrivateMemoryUpdateResult>;
  addRepository(
    input: Omit<CoreWorkspaceRepositoryAddParams, '_meta'> & {
      repositorySelectionPath?: string;
    },
    call: CoreWorkspaceMetadataCall,
  ): Promise<CoreWorkspaceRepositoryAddResult>;
  removeRepository(
    input: Revisioned & { repoId: string },
    call: CoreWorkspaceMetadataCall,
  ): Promise<CoreWorkspaceRepositoryRemoveResult>;
}

export type CoreWorkspaceMetadataHandlers =
  CanopyDispatcherInstructionHandlerMap<Definitions>;

function isScriptValue(value: unknown): value is ScriptValue {
  return (
    value === null || typeof value === 'string' || isScriptDefinition(value)
  );
}

function scriptInputMap(
  scripts: Readonly<Record<string, unknown>> | undefined,
): ScriptInputMap | undefined {
  if (scripts === undefined) return undefined;
  const map: ScriptInputMap = {};
  for (const [name, value] of Object.entries(scripts))
    if (isScriptValue(value)) map[name] = value;
  return map;
}

function scriptsChange(
  change: CoreWorkspaceScriptsChange,
): WorkspaceScriptsChange {
  switch (change.kind) {
    case 'replace':
      return { kind: 'replace', scripts: scriptInputMap(change.scripts) };
    case 'merge-commands':
      return { kind: 'merge-commands', commands: change.commands };
    case 'repositories':
      return {
        kind: 'repositories',
        repos: change.repos.map((repo) => ({
          repoId: repo.repoId,
          scripts: scriptInputMap(repo.scripts),
        })),
      };
    case 'definition':
      if (!isScriptValue(change.value))
        throw new ScriptHookSettingsRefusedError(
          'invalid-request',
          'Invalid script.',
        );
      return {
        kind: 'definition',
        ...(change.repoId !== undefined && { repoId: change.repoId }),
        name: change.name,
        value: change.value,
      };
    case 'remove-definition':
      return {
        kind: 'remove-definition',
        ...(change.repoId !== undefined && { repoId: change.repoId }),
        name: change.name,
      };
  }
}

function startPageChange(
  startPage: CoreWorkspaceUpdateParams['patch']['startPage'],
): WorkspaceStartPageChange | undefined {
  if (startPage === undefined) return undefined;
  if (startPage === null) return { kind: 'set', startPage: null };
  if (startPage.kind === 'inherit') return { kind: 'inherit' };
  if (!isProjectStartPage(startPage))
    throw new WorkspaceMetadataRefusedError(
      'invalid-patch',
      'Invalid start page',
    );
  return { kind: 'set', startPage };
}

const CLOUD_PROJECT_FIELDS = [
  'hostModeEnabled',
  'hostPorts',
  'egressAllowedHosts',
] as const;

function updatePatch(
  patch: CoreWorkspaceUpdateParams['patch'],
): WorkspaceMetadataPatch<string> {
  const cloud = CLOUD_PROJECT_FIELDS.filter(
    (field) => patch[field] !== undefined,
  );
  if (cloud.length > 0)
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: "A cloud project's host settings are unavailable on this host.",
      details: { reason: 'unserved', fields: cloud },
      retry: { kind: 'never' },
    });
  const { name, color, pinned, collapsed, itemSortMode, alwaysShow } = patch;
  const startPage = startPageChange(patch.startPage);
  return {
    ...(name !== undefined && { name }),
    ...(color !== undefined && { color }),
    ...(pinned !== undefined && { pinned }),
    ...(collapsed !== undefined && { collapsed }),
    ...(itemSortMode !== undefined && { itemSortMode }),
    ...(patch.activitySectionOrder !== undefined && {
      activitySectionOrder: patch.activitySectionOrder,
    }),
    ...(alwaysShow !== undefined && { alwaysShow }),
    ...(startPage !== undefined && { startPage }),
    ...(patch.issueTracker !== undefined && {
      issueTracker: patch.issueTracker,
    }),
  };
}

function revisioned(
  workspaceId: string,
  expectedRevision: number | undefined,
): Revisioned {
  return {
    workspaceId,
    ...(expectedRevision !== undefined && { expectedRevision }),
  };
}

function call(context: CanopyHandlerContext): CoreWorkspaceMetadataCall {
  const key = context.metadata.idempotencyKey;
  if (!key) throw new Error('An idempotency key is required.');
  return { caller: context.caller, idempotencyKey: key };
}

export function createCoreWorkspaceMetadataHandlers(
  host: CoreWorkspaceMetadataHost,
): CoreWorkspaceMetadataHandlers {
  const run = async <Result>(
    operation: CoreWorkspaceMetadataCommandName,
    command: () => Promise<Result>,
  ): Promise<Result> => {
    try {
      return await command();
    } catch (error) {
      throw toCoreWorkspaceMetadataWireError(
        CORE_WORKSPACE_METADATA_COMMAND_DEFINITIONS[operation],
        operation,
        error,
      );
    }
  };
  return {
    'core.workspace.update': (params, context) =>
      run('core.workspace.update', () =>
        host.update(
          {
            ...revisioned(params.workspaceId, params.expectedRevision),
            patch: updatePatch(params.patch),
            ...(params.requireKind !== undefined && {
              requireKind: params.requireKind,
            }),
          },
          call(context),
        ),
      ),
    'core.workspace.reorder': (params, context) =>
      run('core.workspace.reorder', async () => {
        const revision = params.expectedRevision !== undefined && {
          expectedRevision: params.expectedRevision,
        };
        await host.reorder(
          'workspaceOrder' in params
            ? { workspaceOrder: params.workspaceOrder, ...revision }
            : {
                visibleWorkspaceIds: params.visibleWorkspaceIds,
                activeWorkspaceId: params.activeWorkspaceId,
                overWorkspaceId: params.overWorkspaceId,
                ...revision,
              },
          call(context),
        );
        return { acknowledged: true };
      }),
    'core.workspace.scripts.update': (params, context) =>
      run('core.workspace.scripts.update', async () => {
        await host.updateScripts(
          {
            ...revisioned(params.workspaceId, params.expectedRevision),
            change: scriptsChange(params.change),
          },
          call(context),
        );
        return {};
      }),
    'core.workspace.planDetection.update': (params, context) =>
      run('core.workspace.planDetection.update', async () => {
        await host.updatePlanDetection(
          {
            ...revisioned(params.workspaceId, params.expectedRevision),
            planDetection:
              normalizeWorkspacePlanDetection(params.planDetection) ?? {},
          },
          call(context),
        );
        return {};
      }),
    'core.workspace.privateMemory.update': (params, context) =>
      run('core.workspace.privateMemory.update', () =>
        host.updatePrivateMemory(
          {
            ...revisioned(params.workspaceId, params.expectedRevision),
            privateMemory: params.privateMemory,
          },
          call(context),
        ),
      ),
    'core.workspace.repository.add': (params, context) =>
      run('core.workspace.repository.add', () =>
        host.addRepository(
          {
            ...revisioned(params.workspaceId, params.expectedRevision),
            repository: params.repository,
            ...(context.metadata.repositorySelectionPath !== undefined && {
              repositorySelectionPath: context.metadata.repositorySelectionPath,
            }),
          },
          call(context),
        ),
      ),
    'core.workspace.repository.remove': (params, context) =>
      run('core.workspace.repository.remove', () =>
        host.removeRepository(
          {
            ...revisioned(params.workspaceId, params.expectedRevision),
            repoId: params.repoId,
          },
          call(context),
        ),
      ),
  };
}
