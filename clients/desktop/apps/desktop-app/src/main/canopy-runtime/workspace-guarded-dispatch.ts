import { randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CORE_WORKSPACE_COWORK_UPDATE_ACCOUNT_MCP_REFS_REVISION,
  CORE_WORKSPACE_PLUGINS_UPDATE_ACCOUNT_MCP_REFS_REVISION,
  CoreWorkspaceCoworkUpdateParamsSchema,
  CoreWorkspacePluginsUpdateParamsSchema,
  CoreWorktreeReorderParamsSchema,
  CoreWorktreeUpdateParamsSchema,
  type CanopyCallerDescriptor,
  type CoreWorkspacePluginsUpdateResult,
} from '@canopy/protocol/canopy-core';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import {
  CORE_WORKSPACE_GUARDED_COMMAND_DEFINITIONS,
  type CoreWorkspaceGuardedCommandName,
} from '@canopy/core-runtime/node/workspace/guarded-commands';
import {
  validateWorkspaceRetentionPatch,
  WorkspaceRetentionRefusedError,
  type WorkspaceRetentionUpdateOutcome,
  type WorkspaceRetentionUpdateRequest,
} from '../lib/workspace-retention';
import {
  updateWorkspacePlugins,
  recordWorkspacePluginDefaultsSave,
  type WorkspacePluginsUpdateOutcome,
  type WorkspacePluginsUserChange,
  type WorkspacePluginsUserChangeRequest,
} from '../lib/workspace-plugin-defaults';
import {
  admitCoworkSettingsDaemonSave,
  prepareCoworkSettingsDaemonSave,
  refuseUnwritableCoworkScope,
  updateCoworkWorkspaceSettings,
  withCoworkSettingsHold,
  type CoworkSettingsUpdateOutcome,
  type CoworkSettingsUpdateRequest,
} from '../lib/cowork-workspace-crud';
import { CoworkWorkspaceRecordRefusedError } from '../lib/cowork-workspace-records';
import {
  moveWorktree,
  updateWorktree,
  type WorktreeMoveRequest,
  type WorktreeUpdateOutcome,
  type WorktreeUpdateRequest,
} from '../lib/worktree-update';
import { isDaemonRoutableWindowCaller } from './daemon-routable-caller';
import { getWorkspaceIndexRepository } from '../lib/sidebar-items';
import { admitCoworkIndex } from '../lib/worktree-record-decision-apply';
import {
  admitCoworkPluginDefaults,
  pluginDefaultsReadRefusal,
  routeCoworkSettingsUpdate,
  routeWorkspaceRetentionUpdate,
  routeWorkspacePluginDefaultsUpdate,
  routeWorktreeMove,
  routeWorktreeUpdate,
} from '../lib/daemon-worktree-settings-route';
import {
  NORMALIZE_PROJECT_CHATS,
  prepareDaemonPluginDefaultsSave,
  normalizeWorkspacePluginDefaultsForSave,
} from '../lib/workspace-persistence';
import { normalizePluginSelections } from '@canopy/desktop-shared/lib/plugin-selections-normalization';
import { hasLegacyAccountMcpRefs } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  accountMcpRefsSaveAccount,
  daemonAccountMcpRefsAccount,
} from '../lib/daemon-account-mcp-refs';
import type {
  DaemonPluginDefaultsLegacyAccountRefs,
  DaemonWorktreeSettingsClient,
} from '../lib/daemon-worktree-settings-route';
import {
  project,
  type WorkspaceMetadataProjection,
  type WorkspaceMetadataProjectionTarget,
} from './workspace-metadata-dispatch';

function withGrants(
  caller: CanopyCallerDescriptor,
  operation: CoreWorkspaceGuardedCommandName,
): CanopyCallerDescriptor {
  return {
    ...caller,
    grants: [
      ...CORE_WORKSPACE_GUARDED_COMMAND_DEFINITIONS[operation].requiredGrants,
    ],
  };
}

function revision(request: { expectedRevision?: number }): {
  expectedRevision?: number;
} {
  return request.expectedRevision === undefined
    ? {}
    : { expectedRevision: request.expectedRevision };
}

function defined<T>(
  record: Readonly<Record<string, T | undefined>>,
): Record<string, T> {
  const kept: Record<string, T> = {};
  for (const [key, value] of Object.entries(record))
    if (value !== undefined) kept[key] = value;
  return kept;
}

function definedEntries(value: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  );
}

function wirePluginsChange(change: WorkspacePluginsUserChange): unknown {
  switch (change.kind) {
    case 'setDefaults':
      return {
        kind: change.kind,
        defaultPluginSelections: definedEntries(change.defaultPluginSelections),
      };
    case 'selectRecommended':
      return {
        kind: change.kind,
        selections: [...change.selections],
        optOutKeys: [...change.optOutKeys],
        clearOptOutKeys: [...change.clearOptOutKeys],
      };
    case 'addMcpAccount':
      return undefined;
  }
}

function pluginsAccountMcpRefsAccount(
  accountId: string | null,
): (client: DaemonWorktreeSettingsClient) => Promise<string | null> {
  return (client) =>
    daemonAccountMcpRefsAccount(
      client,
      'core.workspace.plugins.update',
      CORE_WORKSPACE_PLUGINS_UPDATE_ACCOUNT_MCP_REFS_REVISION,
      accountId,
    );
}

function pluginDefaultsLegacyAccountRefs(
  raw: ChatTabPluginSelections,
  accountId: string | null,
  prepare: (canonical: ChatTabPluginSelections) => () => Promise<string>,
): DaemonPluginDefaultsLegacyAccountRefs | undefined {
  if (!hasLegacyAccountMcpRefs(raw)) return undefined;
  return {
    startedAs: accountId,
    account: pluginsAccountMcpRefsAccount(accountId),
    canonicalize: async () => {
      const canonical = await normalizeWorkspacePluginDefaultsForSave(
        raw,
        accountId,
      );
      return {
        change: wirePluginsChange({
          kind: 'setDefaults',
          defaultPluginSelections: canonical,
        }),
        prepare: prepare(canonical),
      };
    },
  };
}

export function routeDefaultPluginsSave(
  request: {
    workspaceId: string;
    expectedRevision?: number;
    idempotencyKey?: string;
  },
  selections: Extract<
    WorkspacePluginsUserChange,
    { kind: 'setDefaults' }
  >['defaultPluginSelections'],
  caller: CanopyCallerDescriptor,
  prepare: () => Promise<string>,
  legacyAccountRefs?: DaemonPluginDefaultsLegacyAccountRefs,
): ReturnType<typeof routeWorkspacePluginDefaultsUpdate> {
  return routeWorkspacePluginDefaultsUpdate(
    {
      workspaceId: request.workspaceId,
      ...revision(request),
      ...(request.idempotencyKey !== undefined && {
        idempotencyKey: request.idempotencyKey,
      }),
      change: wirePluginsChange({
        kind: 'setDefaults',
        defaultPluginSelections: selections,
      }),
    },
    caller,
    prepare,
    legacyAccountRefs,
  );
}

function wireCoworkSettings(
  request: CoworkSettingsUpdateRequest,
): Record<string, unknown> {
  return definedEntries({
    description: request.description,
    defaultModel: request.defaultModel,
    defaultPresetId: request.defaultPresetId,
    presets: request.presets,
    archiveRetentionDays: request.archiveRetentionDays,
    autoArchiveDays: request.autoArchiveDays,
    starterPrompts: request.starterPrompts,
    startPage: request.startPage,
  });
}

function coworkNotFound(workspaceId: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'core.workspace.notFound',
    message: `Project ${workspaceId} not found.`,
    details: { reason: 'not-found' },
    retry: { kind: 'never' },
  });
}

const PROJECTED_UNCHECKED_REVISION = 0;

export interface ProjectedWorkspaceGuardedCommands {
  updatePlugins(
    request: WorkspacePluginsUserChangeRequest,
  ): Promise<WorkspacePluginsUpdateOutcome>;
  updateCoworkSettings(
    request: CoworkSettingsUpdateRequest,
  ): Promise<CoworkSettingsUpdateOutcome>;
  admitCoworkDefaultPlugins(request: {
    workspaceId: string;
    defaultPluginSelections: ChatTabPluginSelections;
  }): () => Promise<CoreWorkspacePluginsUpdateResult>;
  updateRetention(
    request: WorkspaceRetentionUpdateRequest,
  ): Promise<WorkspaceRetentionUpdateOutcome>;
  updateWorktree(request: WorktreeUpdateRequest): Promise<void>;
  moveWorktree(request: WorktreeMoveRequest): Promise<void>;
}

export function projectedWorkspaceGuardedCommands(
  target: WorkspaceMetadataProjectionTarget,
): ProjectedWorkspaceGuardedCommands {
  const { dispatcher, caller } = target;
  const accountId = accountMcpRefsSaveAccount();
  const options = (
    operation: CoreWorkspaceGuardedCommandName,
    idempotencyKey: string,
  ): {
    caller: CanopyCallerDescriptor;
    metadata: { idempotencyKey: string };
  } => ({
    caller: withGrants(caller, operation),
    metadata: { idempotencyKey },
  });
  return {
    async updatePlugins(request) {
      if (
        request.change.kind === 'setDefaults' &&
        (request.source === 'workspace_settings' ||
          request.source === 'project_settings')
      ) {
        const { workspaceId } = request;
        const raw = normalizePluginSelections(
          request.change.defaultPluginSelections,
        );
        const legacy = pluginDefaultsLegacyAccountRefs(
          raw,
          accountId,
          (canonical) => (): Promise<string> =>
            prepareDaemonPluginDefaultsSave(workspaceId, canonical),
        );
        const routed = await routeDefaultPluginsSave(
          request,
          raw,
          caller,
          () =>
            prepareDaemonPluginDefaultsSave(
              workspaceId,
              legacy === undefined ? raw : null,
            ),
          legacy,
        );
        if (routed !== null) {
          await recordWorkspacePluginDefaultsSave(request.workspaceId);
          return routed;
        }
      }
      const run = (): Promise<WorkspacePluginsUpdateOutcome> =>
        updateWorkspacePlugins(request);
      const idempotencyKey = randomUUID();
      const params = CoreWorkspacePluginsUpdateParamsSchema.safeParse({
        workspaceId: request.workspaceId,
        ...revision(request),
        change: wirePluginsChange(request.change),
        _meta: { idempotencyKey },
      });
      if (request.idempotencyKey !== undefined || !params.success) return run();
      const projection: WorkspaceMetadataProjection<WorkspacePluginsUpdateOutcome> =
        { run };
      return project(
        { 'core.workspace.plugins.update': projection },
        projection,
        () =>
          dispatcher.instruction(
            'core.workspace.plugins.update',
            params.data,
            options('core.workspace.plugins.update', idempotencyKey),
          ),
      );
    },
    async updateCoworkSettings(request) {
      if (isDaemonRoutableWindowCaller(caller)) {
        refuseUnwritableCoworkScope(request.projectId);
        const admitted = admitCoworkSettingsDaemonSave(request);
        return withCoworkSettingsHold(request.projectId, () =>
          routeCoworkSettingsUpdate(
            {
              workspaceId: request.projectId,
              ...revision(request),
              ...(request.idempotencyKey !== undefined && {
                idempotencyKey: request.idempotencyKey,
              }),
              settings: definedEntries(admitted),
              prepareSettings: async (daemon) =>
                definedEntries(
                  await prepareCoworkSettingsDaemonSave(
                    request.projectId,
                    admitted,
                    daemon,
                    accountId,
                  ),
                ),
              accountMcpRefsAccount: (client) =>
                daemonAccountMcpRefsAccount(
                  client,
                  'core.workspace.cowork.update',
                  CORE_WORKSPACE_COWORK_UPDATE_ACCOUNT_MCP_REFS_REVISION,
                  accountId,
                ),
              ...(admitted.presets?.some((preset) =>
                hasLegacyAccountMcpRefs(
                  normalizePluginSelections(preset.pluginSelections),
                ),
              ) && { legacyAccountRefs: { startedAs: accountId } }),
            },
            caller,
            (reason, message) =>
              new CoworkWorkspaceRecordRefusedError(reason, message),
          ),
        );
      }
      const run = (): Promise<CoworkSettingsUpdateOutcome> =>
        updateCoworkWorkspaceSettings(request);
      const idempotencyKey = randomUUID();
      const params = CoreWorkspaceCoworkUpdateParamsSchema.safeParse({
        workspaceId: request.projectId,
        ...revision(request),
        settings: wireCoworkSettings(request),
        _meta: { idempotencyKey },
      });
      if (request.idempotencyKey !== undefined || !params.success) return run();
      const projection: WorkspaceMetadataProjection<CoworkSettingsUpdateOutcome> =
        { run };
      return project(
        { 'core.workspace.cowork.update': projection },
        projection,
        () =>
          dispatcher.instruction(
            'core.workspace.cowork.update',
            params.data,
            options('core.workspace.cowork.update', idempotencyKey),
          ),
      );
    },
    admitCoworkDefaultPlugins(request) {
      const { workspaceId } = request;
      const send = admitCoworkPluginDefaults(workspaceId, caller);
      return async () => {
        const raw = normalizePluginSelections(request.defaultPluginSelections);
        const prepare =
          (
            selections: ChatTabPluginSelections,
            always: boolean,
          ): (() => Promise<string>) =>
          () =>
            prepareDaemonPluginDefaultsSave(
              workspaceId,
              (config) => {
                if (config.type !== 'cowork') throw coworkNotFound(workspaceId);
                return always ? NORMALIZE_PROJECT_CHATS : selections;
              },
              pluginDefaultsReadRefusal,
            );
        const legacy = pluginDefaultsLegacyAccountRefs(
          raw,
          accountId,
          (canonical) => prepare(canonical, false),
        );
        return withCoworkSettingsHold(workspaceId, async () => {
          const index = await getWorkspaceIndexRepository().read();
          if (index.authority !== 'ok' && index.authority !== 'absent') {
            const refusal = pluginDefaultsReadRefusal(index.unserved);
            if (refusal) throw refusal;
          }
          admitCoworkIndex(index.authority, index.unserved);
          if (
            !index.entries.some(
              (entry) => entry.id === workspaceId && entry.type === 'cowork',
            )
          )
            throw coworkNotFound(workspaceId);
          return send(
            wirePluginsChange({
              kind: 'setDefaults',
              defaultPluginSelections: raw,
            }),
            prepare(raw, legacy !== undefined),
            legacy,
          );
        });
      };
    },
    async updateRetention(request) {
      validateWorkspaceRetentionPatch(request.patch);
      return routeWorkspaceRetentionUpdate(
        {
          workspaceId: request.workspaceId,
          ...revision(request),
          patch: request.patch,
          ...(request.idempotencyKey !== undefined && {
            idempotencyKey: request.idempotencyKey,
          }),
        },
        caller,
        (reason, message) =>
          new WorkspaceRetentionRefusedError(reason, message),
      );
    },
    async updateWorktree(request) {
      if (
        await routeWorktreeUpdate(
          {
            workspaceId: request.workspaceId,
            worktreeId: request.worktreeId,
            patch: defined({ ...request.patch }),
            ...revision(request),
            ...(request.expectedCreatedAt !== undefined && {
              expectedCreatedAt: request.expectedCreatedAt,
            }),
            ...(request.worktreeOrder !== undefined && {
              worktreeOrder: request.worktreeOrder,
            }),
            ...(request.idempotencyKey !== undefined && {
              idempotencyKey: request.idempotencyKey,
            }),
          },
          caller,
        )
      )
        return;
      const run = (): Promise<WorktreeUpdateOutcome> => updateWorktree(request);
      const idempotencyKey = randomUUID();
      const params = CoreWorktreeUpdateParamsSchema.safeParse({
        scope: { workspaceId: request.workspaceId },
        worktreeId: request.worktreeId,
        expectedRevision:
          request.expectedRevision ?? PROJECTED_UNCHECKED_REVISION,
        patch: defined({ ...request.patch }),
        _meta: { idempotencyKey },
      });
      if (request.idempotencyKey !== undefined || !params.success) {
        await run();
        return;
      }
      const projection: WorkspaceMetadataProjection<WorktreeUpdateOutcome> = {
        run,
      };
      await project({ 'core.worktree.update': projection }, projection, () =>
        dispatcher.instruction(
          'core.worktree.update',
          params.data,
          options('core.worktree.update', idempotencyKey),
        ),
      );
    },
    async moveWorktree(request) {
      if (await routeWorktreeMove(request, caller)) return;
      const run = (): Promise<void> => moveWorktree(request);
      const idempotencyKey = randomUUID();
      const params = CoreWorktreeReorderParamsSchema.safeParse({
        workspaceId: request.workspaceId,
        activeWorktreeId: request.activeWorktreeId,
        overWorktreeId: request.overWorktreeId,
        ...revision(request),
        _meta: { idempotencyKey },
      });
      if (request.idempotencyKey !== undefined || !params.success) return run();
      const projection: WorkspaceMetadataProjection<void> = { run };
      return project({ 'core.worktree.reorder': projection }, projection, () =>
        dispatcher.instruction(
          'core.worktree.reorder',
          params.data,
          options('core.worktree.reorder', idempotencyKey),
        ),
      );
    },
  };
}
