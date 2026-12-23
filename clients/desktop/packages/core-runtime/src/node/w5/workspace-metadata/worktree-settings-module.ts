import {
  CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS,
  CORE_SIDEBAR_GROUP_INSTRUCTION_DEFINITIONS,
  CORE_SIDEBAR_GROUP_QUERY_DEFINITIONS,
  CORE_SIDEBAR_GROUP_READ_GRANT,
  CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS,
  CORE_WORK_ENTRY_QUERY_DEFINITIONS,
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_CREATE_CREATION_TOKEN_REVISION,
  CORE_WORKSPACE_COWORK_UPDATE_ACCOUNT_MCP_REFS_REVISION,
  CORE_WORKSPACE_COWORK_UPDATE_WORK_ENTRY_BASELINE_REVISION,
  CORE_WORKSPACE_PLUGINS_UPDATE_ACCOUNT_MCP_REFS_REVISION,
  CORE_WORKTREE_UPDATE_HOST_FIELDS_REVISION,
  CORE_WORKTREE_UPDATE_SCHEMA_REVISIONS,
  CoreWorktreeCommandResultSchema,
  type CanopyCallerDescriptor,
  type CanopyWorkspaceScope,
  type CoreWorktreeCommandResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeInstructionGuard,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../../runtime/errors';
import { projectCoreWorktree } from '../../workspace/core-workspace-projection';
import {
  createCoreWorkspaceGuardedHandlers,
  type CoreWorkspaceGuardedHandlers,
  type CoreWorkspaceGuardedHost,
} from '../../workspace/guarded-commands';
import type { CanopyHandlerContext } from '../../../runtime/types';
import type { CoreWorktreeRow } from '../../workspace/core-workspace-projection';
import {
  CoreGuardedRefusedError,
  toCoreGuardedWireError,
} from '../../workspace/guarded-wire-errors';
import type { WorkspaceLifecycleSerializer } from '../workspace-lifecycle-serializer';
import { CoreWorkspaceAddressRefusedError } from '../../workspace/metadata-wire-errors';
import {
  createW5DaemonMetadataBinding,
  W5_READ_ONLY_SCOPE_MESSAGE,
  W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID,
  type W5DaemonMetadataBinding,
  type W5DaemonMetadataBindingOptions,
} from './daemon-binding';
import type { W5WorktreeOutcome } from '../worktree-outcome';
import {
  createW5WorktreeSidebarGroups,
  type W5WorktreeSidebarGroupHost,
} from '../../sidebar-groups/w5-worktree-reconcile';
import {
  createSidebarGroupAssignHandler,
  createSidebarGroupLifecycleHandlers,
} from '../../sidebar-groups/lifecycle';
import { createW5SidebarGroupLifecycleHost } from '../../sidebar-groups/daemon-host';
import {
  createW5WorkEntryHost,
  type W5WorkEntryHostDeps,
} from '../../work-entries/daemon-host';
import { w5RecordPathFor } from '../record-port/contract';
import { W5CoworkSettingsRefusedError } from './cowork-settings';
import { fingerprintW5File } from '../commit-log/fingerprint';
import { w5DaemonReceiptCaller } from './receipt-caller';
import { toCoreLifecycleWireError } from '../../workspace/lifecycle-wire-errors';
import {
  W5WorktreeSettingsRefusedError,
  w5WorktreeSettingsOutcomeRow,
} from './worktree-settings';

/*
 * `core.worktree.update` (#22), `core.worktree.reorder` (#23) and
 * `core.workspace.retention.update` (#11) on the daemon's W5 host
 * (CAN-9912, W5 PR-B). Main sends the local window's own saves here on its
 * own session; no window, bridge, Portal or CLI connection reaches them.
 * The two worktree writes need `core.worktree.write`, which only the
 * launching desktop's proven peer holds (CAN-8885). Retention needs the
 * peer's marker too, since `core.workspace.write` reaches every same-user
 * peer (tracked before W15).
 */

export const W5_HOSTED_WORKTREE_SETTINGS_OPERATIONS: readonly string[] = [
  'core.worktree.update',
  'core.worktree.reorder',
  'core.worktree.pipelineResults.markSeen',
];
export const W5_HOSTED_RETENTION_OPERATIONS: readonly string[] = [
  'core.workspace.retention.update',
];
export const W5_HOSTED_COWORK_SETTINGS_OPERATIONS: readonly string[] = [
  'core.workspace.cowork.update',
];
/** The managed Cowork create (CAN-9912 L6 S1), for the Cowork marker's peer. */
export const W5_HOSTED_COWORK_CREATE_OPERATIONS: readonly string[] = [
  'core.workspace.create',
];
export const W5_HOSTED_PLUGIN_DEFAULTS_OPERATIONS: readonly string[] = [
  'core.workspace.plugins.update',
];
export const DAEMON_PLUGIN_DEFAULTS_PEER_GRANT = 'core.workspace.plugins.write';
export const DAEMON_PLUGIN_DEFAULTS_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [DAEMON_PLUGIN_DEFAULTS_PEER_GRANT];

/** The marker only the launching desktop's proven peer holds (CAN-9912). */
export const DAEMON_RETENTION_PEER_GRANT = 'core.workspace.retention.write';
export const DAEMON_RETENTION_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [DAEMON_RETENTION_PEER_GRANT];

/** The Cowork settings marker only the launching desktop's proven peer holds (CAN-9912). */
export const DAEMON_COWORK_SETTINGS_PEER_GRANT = 'core.workspace.cowork.write';
export const DAEMON_COWORK_SETTINGS_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [DAEMON_COWORK_SETTINGS_PEER_GRANT];

/**
 * The sidebar group writes a code project's group file and worktree order
 * (CAN-9912 B-1), served with the reconcile's host, for the peer holding
 * `core.sidebar.write`.
 */
export const W5_HOSTED_SIDEBAR_GROUP_OPERATIONS = [
  'core.sidebar.group.list',
  'core.sidebar.group.create',
  'core.sidebar.group.assign',
  'core.sidebar.group.update',
  'core.sidebar.group.ungroup',
  'core.sidebar.group.item.move',
  'core.sidebar.group.move',
] as const;
export const DAEMON_SIDEBAR_GROUP_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = ['core.sidebar.write', CORE_SIDEBAR_GROUP_READ_GRANT];

const UPDATE = 'core.worktree.update';
const LIST_GROUP = 'core.sidebar.group.list';
const ASSIGN_GROUP = 'core.sidebar.group.assign';
const CREATE_GROUP = 'core.sidebar.group.create';
const UPDATE_GROUP = 'core.sidebar.group.update';
const UNGROUP = 'core.sidebar.group.ungroup';
const MOVE_ITEM = 'core.sidebar.group.item.move';
const MOVE_GROUP = 'core.sidebar.group.move';
const REORDER = 'core.worktree.reorder';
const MARK_PIPELINE_RESULTS_SEEN = 'core.worktree.pipelineResults.markSeen';
const WORK_ENTRY_REORDER = 'core.workEntry.reorder';
const WORK_ENTRY_LIST = 'core.workEntry.list';
const WORK_ENTRY_UPDATE = 'core.workEntry.update';
/** Title and status patches as well as the pin (CAN-9912 L6). */
const WORK_ENTRY_UPDATE_FULL_PATCH_REVISION = 2;
const RETENTION = 'core.workspace.retention.update';
const COWORK = 'core.workspace.cowork.update';
const PLUGINS = 'core.workspace.plugins.update';
const CREATE = 'core.workspace.create';
// Revision 3's creation token (CAN-9912). Revisions are cumulative, so a bare
// revision 2 or 3 selector is served; revision 2's `workspaceId` claim stays
// unserved, refused field by field.
const SERVED = new Set([
  'name',
  'source',
  'creationToken',
  'revision',
  '_meta',
]);
const TOKEN_REVISION = CORE_WORKSPACE_CREATE_CREATION_TOKEN_REVISION;

const INDEX_UNAVAILABLE_MESSAGE =
  "Couldn't update this project because the project list couldn't be read. Try again.";
const SCOPE_UNAVAILABLE_MESSAGE = 'The selected worktree scope is unavailable.';
const WORKTREE_NOT_FOUND_MESSAGE = 'Worktree not found.';

function unserved(): never {
  throw new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This command is unavailable on this host.',
    retry: { kind: 'never' },
  });
}

/**
 * RR5: the workspace is in the index exactly once, or the call is refused
 * before any key is reserved.
 */
async function admitWorkspace(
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
  if (readable === 0)
    throw new CoreWorkspaceAddressRefusedError(
      'not-found',
      `Project ${workspaceId} not found.`,
    );
}

/**
 * The workspace a #22 call names. The daemon resolves no unscoped worktree
 * id and selects no organization, target or other authority, so only a
 * scope naming the workspace (and, at most, this same worktree) is served.
 */
function scopedWorkspace(
  worktreeId: string,
  scope: CanopyWorkspaceScope | undefined,
): string {
  if (
    !scope?.workspaceId ||
    scope.targetId !== undefined ||
    scope.authorityId !== undefined ||
    scope.organizationId !== undefined ||
    scope.chatId !== undefined ||
    scope.operationId !== undefined ||
    scope.executionId !== undefined ||
    scope.repoId !== undefined
  )
    throw new CoreGuardedRefusedError(
      'scope-unavailable',
      SCOPE_UNAVAILABLE_MESSAGE,
    );
  if (scope.worktreeId !== undefined && scope.worktreeId !== worktreeId)
    throw new CoreGuardedRefusedError('not-found', WORKTREE_NOT_FOUND_MESSAGE);
  return scope.workspaceId;
}

/** #22's result, as `core.worktree.get` projects the row, without a revision. */
function worktreeResult(
  workspaceId: string,
  row: CoreWorktreeRow,
): CoreWorktreeCommandResult {
  const result = CoreWorktreeCommandResultSchema.safeParse(
    projectCoreWorktree(workspaceId, row),
  );
  if (!result.success)
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message:
        "This worktree's details can't be returned here, so nothing was changed.",
      details: { reason: 'result-unavailable' },
      retry: { kind: 'never' },
    });
  return result.data;
}

/**
 * A saved outcome as the page projects it. The outcome keeps no health
 * observation, so neither answer carries one.
 */
function savedRow(saved: W5WorktreeOutcome): CoreWorktreeRow {
  return {
    uuid: saved.id,
    ...(saved.displayName !== undefined && { displayName: saved.displayName }),
    branchName: saved.branchName,
    createdAt: saved.createdAt,
    ...(saved.label !== undefined && { label: saved.label }),
    ...(saved.setupPhase !== undefined && { setupPhase: saved.setupPhase }),
    ...(saved.trackedBaseBranch !== undefined && {
      trackedBaseBranch: saved.trackedBaseBranch,
    }),
  };
}

/** A command's refusal as the guarded wire maps it. */
async function wireRefusals<T>(command: () => Promise<T>): Promise<T> {
  try {
    return await command();
  } catch (error) {
    if (
      error instanceof W5WorktreeSettingsRefusedError ||
      error instanceof W5CoworkSettingsRefusedError
    )
      throw new CoreGuardedRefusedError(error.reason, error.message, error);
    throw error;
  }
}

function createW5DaemonWorktreeSettingsHost(
  binding: W5DaemonMetadataBinding,
  admitNewKey: () => Promise<void>,
  /** The call's signal: its connection's, aborted when the caller is gone. */
  signal: AbortSignal,
  allowRecommended: boolean,
): CoreWorkspaceGuardedHost {
  const forCall = (
    principalId: string,
    workspaceId: string,
  ): ReturnType<W5DaemonMetadataBinding['forCall']> =>
    binding.forCall(principalId, {
      admitAddress: async () => {
        await admitWorkspace(binding, workspaceId);
        await admitNewKey();
      },
    });
  const commands = (
    principalId: string,
    workspaceId: string,
  ): ReturnType<W5DaemonMetadataBinding['forCall']>['worktreeSettings'] =>
    forCall(principalId, workspaceId).worktreeSettings;
  return {
    updateHooks: unserved,
    async updatePlugins(input, call) {
      // Other plugin changes retain their own execution paths. Only this
      // peer can attest main's legacy-chat normalization precondition.
      if (input.pluginDefaultsPreimage === undefined) return unserved();
      const commands = binding.forCall(call.caller.principalId, {
        admitAddress: async () => {
          await admitWorkspace(binding, input.workspaceId);
          await admitNewKey();
        },
      });
      // CAN-9911: a recommended connector's "use here", which main sends as
      // core.catalog.recommendedConnectors.useHere.
      if (input.change.kind === 'addMcpAccount')
        return commands.addPluginMcpAccount({
          workspaceId: input.workspaceId,
          ...(input.expectedRevision !== undefined && {
            expectedRevision: input.expectedRevision,
          }),
          idempotencyKey: call.idempotencyKey,
          ref: input.change.ref,
          replaceConfigIds: input.change.replaceConfigIds,
          onlyIfNoneSelected: input.change.onlyIfNoneSelected,
          ...(input.change.expectedOwner !== undefined && {
            expectedOwner: input.change.expectedOwner,
          }),
          pluginDefaultsPreimage: input.pluginDefaultsPreimage,
          ...(input.expectedCloudAccountId !== undefined && {
            expectedCloudAccountId: input.expectedCloudAccountId,
          }),
          signal,
        });
      if (allowRecommended && input.change.kind === 'selectRecommended')
        return commands.selectRecommendedPlugins({
          workspaceId: input.workspaceId,
          expectedRevision: input.expectedRevision,
          idempotencyKey: call.idempotencyKey,
          change: input.change,
          pluginDefaultsPreimage: input.pluginDefaultsPreimage,
          ...(input.expectedCloudAccountId !== undefined && {
            expectedCloudAccountId: input.expectedCloudAccountId,
          }),
        });
      if (input.change.kind !== 'setDefaults') return unserved();
      return commands.updatePluginDefaults({
        workspaceId: input.workspaceId,
        expectedRevision: input.expectedRevision,
        idempotencyKey: call.idempotencyKey,
        defaultPluginSelections: input.change.defaultPluginSelections,
        pluginDefaultsPreimage: input.pluginDefaultsPreimage,
        ...(input.expectedCloudAccountId !== undefined && {
          expectedCloudAccountId: input.expectedCloudAccountId,
        }),
      });
    },
    async updateCoworkSettings(input, call) {
      const outcome = await wireRefusals(() =>
        forCall(
          call.caller.principalId,
          input.workspaceId,
        ).coworkSettings.updateCoworkSettings({
          workspaceId: input.workspaceId,
          ...(input.expectedRevision !== undefined && {
            expectedRevision: input.expectedRevision,
          }),
          settings: input.settings,
          ...(input.expectedCloudAccountId !== undefined && {
            expectedCloudAccountId: input.expectedCloudAccountId,
          }),
          idempotencyKey: call.idempotencyKey,
        }),
      );
      return { workspaceId: outcome.workspaceId };
    },
    setWorktreeHooksPaused: unserved,
    async updateRetention(input, call) {
      const outcome = await wireRefusals(() =>
        commands(call.caller.principalId, input.workspaceId).updateRetention({
          workspaceId: input.workspaceId,
          ...(input.expectedRevision !== undefined && {
            expectedRevision: input.expectedRevision,
          }),
          patch: input.patch,
          idempotencyKey: call.idempotencyKey,
        }),
      );
      return {
        workspaceId: outcome.workspaceId,
        activityBaselineRecorded: outcome.activityBaselineRecorded,
      };
    },
    async updateWorktree(input, call) {
      const workspaceId = scopedWorkspace(input.worktreeId, input.scope);
      const { outcome } = await wireRefusals(() =>
        commands(call.caller.principalId, workspaceId).updateWorktree({
          workspaceId,
          worktreeId: input.worktreeId,
          expectedRevision: input.expectedRevision,
          patch: input.patch,
          ...(input.expectedCreatedAt !== undefined && {
            expectedCreatedAt: input.expectedCreatedAt,
          }),
          ...(input.worktreeOrder !== undefined && {
            worktreeOrder: input.worktreeOrder,
          }),
          idempotencyKey: call.idempotencyKey,
          // A row the page cannot carry is refused before the commit.
          admitRow: (row) => {
            worktreeResult(
              workspaceId,
              savedRow(w5WorktreeSettingsOutcomeRow(row)),
            );
          },
        }),
      );
      // The saved outcome's row on the first answer and on a replay alike,
      // so a same-key retry answers exactly what the first call did (D-2).
      return worktreeResult(workspaceId, savedRow(outcome.worktree));
    },
    async reorderWorktree(input, call) {
      await wireRefusals(() =>
        commands(call.caller.principalId, input.workspaceId).moveWorktree({
          workspaceId: input.workspaceId,
          activeWorktreeId: input.activeWorktreeId,
          overWorktreeId: input.overWorktreeId,
          ...(input.expectedRevision !== undefined && {
            expectedRevision: input.expectedRevision,
          }),
          idempotencyKey: call.idempotencyKey,
        }),
      );
    },
  };
}

export interface W5HostedWorktreeSettingsModuleOptions extends W5DaemonMetadataBindingOptions {
  /**
   * The daemon's instruction guard (the owner's mutation fence), run when a
   * new key is admitted (a same-key retry replays first, as CAN-4370
   * requires) and released once settled.
   */
  readonly guard?: RuntimeInstructionGuard;
  /** The sidebar group reconcile's host (CAN-9912); gates revision 3. */
  readonly sidebarGroupHost?: W5WorktreeSidebarGroupHost & {
    readonly readGroupChildBranchesWithBaseForList?: (
      signal?: AbortSignal,
    ) => Promise<boolean | undefined>;
  };
  /**
   * Work Entry list, reorder and update (CAN-9912 L6 W5) and the Cowork save's Auto
   * Delete baseline (CAN-10387), with the group host; gates
   * `core.workspace.cowork.update` revision 3.
   */
  readonly workEntries?: W5WorkEntryHostDeps;
  /**
   * The daemon's workspace lifecycle serializer (CAN-9912 L6 D3-0): a
   * retention change holds its workspace's turn, so no daemon archive,
   * delete or purge of that workspace runs beside it.
   */
  readonly lifecycle?: W5RetentionLifecycle;
}

/** Main's split-lease refusal, as the daemon gives it (CAN-9912 L6 D3-0). */
export const W5_RETENTION_SPLIT_LOCKED_MESSAGE =
  'Cannot change deletion retention while this project is being split.';

export interface W5RetentionLifecycle {
  readonly serializer: WorkspaceLifecycleSerializer;
  /**
   * Why a retention change of this workspace is refused now (a split lock
   * the owner published on one of its worktrees), or undefined. Asked once
   * the turn is held, before anything is read or a key is reserved.
   */
  readonly retentionBusy: (workspaceId: string) => string | undefined;
}

type GuardedCall = <T>(
  operation: string,
  params: unknown,
  context: CanopyHandlerContext,
  invoke: (handlers: CoreWorkspaceGuardedHandlers) => Promise<T>,
) => Promise<T>;

/** Runs one call with the guard admitted per new key and released after. */
function guardedCalls(
  binding: W5DaemonMetadataBinding,
  guard: RuntimeInstructionGuard | undefined,
  coworkUpdateRevision?: number,
  allowRecommended = false,
): GuardedCall {
  return async (operation, params, context, invoke) => {
    const releases: (() => void)[] = [];
    const admitNewKey = async (): Promise<void> => {
      const release = await guard?.(operation, params, context);
      if (release) releases.push(release);
    };
    try {
      return await invoke(
        createCoreWorkspaceGuardedHandlers(
          createW5DaemonWorktreeSettingsHost(
            binding,
            admitNewKey,
            context.signal,
            allowRecommended,
          ),
          coworkUpdateRevision === undefined ? {} : { coworkUpdateRevision },
        ),
      );
    } finally {
      for (const release of releases) release();
    }
  };
}

type PluginsUpdate = CoreWorkspaceGuardedHandlers[typeof PLUGINS];

/** `core.workspace.plugins.update` for the peer holding the plugins marker. */
function pluginsUpdate(guarded: GuardedCall): PluginsUpdate {
  return async (params, context) => {
    if (!context.caller.grants.includes(DAEMON_PLUGIN_DEFAULTS_PEER_GRANT))
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message:
          "Couldn't save default plugins with this app connection. Restart the background service and try again.",
        retry: { kind: 'never' },
      });
    return guarded(PLUGINS, params, context, async (handlers) =>
      handlers[PLUGINS](params, context),
    );
  };
}

/**
 * The W5 host's `core.workspace.plugins.update` as one call, for another
 * daemon operation that decides a plugins change (CAN-9911: a recommended
 * connector's "use here"). Same grant, fence and receipts as the module's.
 */
export function createW5HostedPluginsUpdate(
  options: W5HostedWorktreeSettingsModuleOptions,
): PluginsUpdate {
  return pluginsUpdate(
    guardedCalls(createW5DaemonMetadataBinding(options), options.guard),
  );
}

/**
 * Internal composition only. Check the indexed workspace and chat preimage
 * before an install, then check both again under the normal W5 write fence.
 * The peer cannot submit invented selections on the public settings route.
 */
export function createW5RecommendedPluginsPort(
  options: W5HostedWorktreeSettingsModuleOptions,
): {
  prepare: (
    workspaceId: string,
    context: CanopyHandlerContext,
  ) => Promise<void>;
  update: PluginsUpdate;
} {
  const binding = createW5DaemonMetadataBinding(options);
  return {
    prepare: async (workspaceId, context) => {
      if (
        !context.caller.grants.includes(DAEMON_PLUGIN_DEFAULTS_PEER_GRANT) ||
        workspaceId === W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID
      )
        throw new CanopyOperationError({
          kind: 'permission_denied',
          message: 'Cannot change plugin defaults for this project.',
          retry: { kind: 'never' },
        });
      const { pluginDefaultsPreimage } = context.metadata;
      if (!pluginDefaultsPreimage)
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'The project chats were not prepared.',
          retry: { kind: 'never' },
        });
      // An address refusal stays raw: the caller projects it onto its own
      // wire with the workspace code (CAN-9911).
      await admitWorkspace(binding, workspaceId);
      const manifest = await binding.readManifest(workspaceId);
      if (
        manifest.authority !== 'ok' ||
        fingerprintW5File(manifest.raw) !== pluginDefaultsPreimage
      )
        throw new CanopyOperationError({
          kind: 'conflict',
          message:
            'The project changed while its chats were being updated. Refresh and try again.',
          retry: { kind: 'after_refresh', resource: 'workspaces' },
        });
    },
    update: pluginsUpdate(
      guardedCalls(binding, options.guard, undefined, true),
    ),
  };
}

/** The three settings writes on the daemon's W5 host (CAN-9912). */
export function createW5HostedWorktreeSettingsModule(
  options: W5HostedWorktreeSettingsModuleOptions,
): RuntimeModule {
  const readGrouping = options.sidebarGroupHost;
  const workEntryHost =
    readGrouping &&
    options.workEntries &&
    createW5WorkEntryHost({
      ...options.workEntries,
      root: options.host.root,
      readManifest: (workspaceId) => binding.readManifest(workspaceId),
      // `null`: a partial or unreadable index proves nothing.
      isIndexed: async (workspaceId) => {
        const { entries, authority } = await binding.index.read();
        if (entries.some(({ id }) => id === workspaceId)) return true;
        return authority === 'ok' || authority === 'absent' ? false : null;
      },
      orderGroups: readGrouping.orderGroups,
    });
  const binding: W5DaemonMetadataBinding = createW5DaemonMetadataBinding({
    ...options,
    ...(workEntryHost && {
      coworkWorkEntryBaseline: {
        readManifest: (workspaceId) => binding.readManifest(workspaceId),
        touchAll: (workspaceId, touchedAt) =>
          workEntryHost.touchAll(workspaceId, touchedAt),
      },
    }),
    ...(readGrouping && {
      sidebarGroups: createW5WorktreeSidebarGroups({
        ...readGrouping,
        root: options.host.root,
        appWorkspacesRoot: options.workEntries?.appWorkspacesRoot,
        readItemSortMode: async (workspaceId) => {
          const read = await binding.readManifest(workspaceId);
          return read.authority === 'ok' &&
            read.document.itemSortMode === 'last-updated'
            ? 'last-updated'
            : 'manual';
        },
        warn: (event) => options.warn?.(event, {}),
      }),
    }),
  });
  // Advertised only with the Work Entry stamp it promises, and revision 4
  // (built on it) only with the account list too (CAN-10590).
  const coworkUpdateRevision = workEntryHost
    ? options.accountMcpRefs
      ? CORE_WORKSPACE_COWORK_UPDATE_ACCOUNT_MCP_REFS_REVISION
      : CORE_WORKSPACE_COWORK_UPDATE_WORK_ENTRY_BASELINE_REVISION
    : undefined;
  const guarded = guardedCalls(binding, options.guard, coworkUpdateRevision);
  const groupHost =
    readGrouping &&
    createW5SidebarGroupLifecycleHost({
      ...readGrouping,
      readManifest: (workspaceId, signal) =>
        binding.readManifest(workspaceId, signal),
      worktreeList: binding.worktreeList,
      ...(workEntryHost && {
        readWorkEntries: (
          workspaceId: string,
          signal?: AbortSignal,
        ): ReturnType<typeof workEntryHost.readEntries> =>
          workEntryHost.readEntries(workspaceId, signal),
      }),
      listPath: (workspaceId) =>
        w5RecordPathFor(binding.root, { kind: 'worktrees', workspaceId }),
      store: binding.store,
      isWritableScope: (workspaceId) =>
        workspaceId !== W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID,
      readOnlyScopeMessage: W5_READ_ONLY_SCOPE_MESSAGE,
    });
  const sidebar = readGrouping &&
    groupHost && {
      ...createSidebarGroupLifecycleHandlers(groupHost),
      [ASSIGN_GROUP]: createSidebarGroupAssignHandler(groupHost.assign),
      ...workEntryHost?.handlers,
    };
  // Each write passes the daemon's guard (its fence) before deciding. The
  // writes are offered only with the reconcile's host (manifest gating).
  const fenced = async <T>(
    operation: string,
    params: unknown,
    context: CanopyHandlerContext,
    run: (handlers: NonNullable<typeof sidebar>) => Promise<T>,
  ): Promise<T> => {
    if (!sidebar) return unserved();
    const release = await options.guard?.(operation, params, context);
    try {
      return await run(sidebar);
    } finally {
      if (release) release();
    }
  };
  return defineRuntimeModule({
    name: 'core.worktree.settings',
    plane: 'core',
    definitions: {
      queries: {
        ...CORE_WORK_ENTRY_QUERY_DEFINITIONS,
        ...CORE_SIDEBAR_GROUP_QUERY_DEFINITIONS,
      },
      instructions: {
        [UPDATE]: CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS[UPDATE],
        [REORDER]: CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[REORDER],
        [MARK_PIPELINE_RESULTS_SEEN]:
          CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
            MARK_PIPELINE_RESULTS_SEEN
          ],
        [RETENTION]: CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[RETENTION],
        [COWORK]: CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[COWORK],
        [PLUGINS]: CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[PLUGINS],
        [CREATE]: CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS[CREATE],
        ...CORE_SIDEBAR_GROUP_INSTRUCTION_DEFINITIONS,
        [WORK_ENTRY_REORDER]:
          CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS[WORK_ENTRY_REORDER],
        [WORK_ENTRY_UPDATE]:
          CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS[WORK_ENTRY_UPDATE],
      },
      streams: {},
    },
    handlers: {
      // Reads: offered with the reconcile's host, without the write fence.
      queries: {
        [WORK_ENTRY_LIST]: (params) => {
          const list = sidebar?.[WORK_ENTRY_LIST];
          return list ? list(params) : unserved();
        },
        [LIST_GROUP]: (params, context) =>
          groupHost ? groupHost.list(params, context.signal) : unserved(),
      },
      instructions: {
        [PLUGINS]: pluginsUpdate(guarded),
        [UPDATE]: (params, context) =>
          guarded(UPDATE, params, context, async (handlers) =>
            handlers[UPDATE](params, context),
          ),
        [REORDER]: (params, context) =>
          guarded(REORDER, params, context, async (handlers) =>
            handlers[REORDER](params, context),
          ),
        [MARK_PIPELINE_RESULTS_SEEN]: async (params, context) => {
          const key = context.metadata.idempotencyKey;
          if (!key) throw new Error('An idempotency key is required.');
          const releases: (() => void)[] = [];
          const admitNewKey = async (): Promise<void> => {
            const release = await options.guard?.(
              MARK_PIPELINE_RESULTS_SEEN,
              params,
              context,
            );
            if (release) releases.push(release);
          };
          try {
            const outcome = await wireRefusals(() =>
              binding
                .forCall(context.caller.principalId, {
                  admitAddress: async () => {
                    await admitWorkspace(binding, params.workspaceId);
                    await admitNewKey();
                  },
                })
                .worktreeSettings.markPipelineResultsSeen({
                  workspaceId: params.workspaceId,
                  worktreeId: params.worktreeId,
                  expectedCreatedAt: params.expectedCreatedAt,
                  seen: params.seen,
                  unseen: params.unseen,
                  idempotencyKey: key,
                }),
            );
            return { newlySeen: outcome.newlySeen };
          } catch (error) {
            throw toCoreGuardedWireError(
              CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
                MARK_PIPELINE_RESULTS_SEEN
              ],
              MARK_PIPELINE_RESULTS_SEEN,
              error,
            );
          } finally {
            for (const release of releases) release();
          }
        },
        [RETENTION]: async (params, context) => {
          if (!context.caller.grants.includes(DAEMON_RETENTION_PEER_GRANT))
            throw new CanopyOperationError({
              kind: 'permission_denied',
              message: 'This retention change is unavailable on this host.',
              retry: { kind: 'never' },
            });
          const save = (): ReturnType<
            CoreWorkspaceGuardedHandlers[typeof RETENTION]
          > =>
            guarded(RETENTION, params, context, async (handlers) =>
              handlers[RETENTION](params, context),
            );
          const lifecycle = options.lifecycle;
          if (!lifecycle) return save();
          return lifecycle.serializer.run(
            params.workspaceId,
            'retention',
            async () => {
              const busy = lifecycle.retentionBusy(params.workspaceId);
              if (busy !== undefined)
                throw toCoreGuardedWireError(
                  CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[RETENTION],
                  RETENTION,
                  new CoreGuardedRefusedError('retention-busy', busy),
                );
              return save();
            },
            context.signal,
          );
        },
        [COWORK]: async (params, context) => {
          if (
            !context.caller.grants.includes(DAEMON_COWORK_SETTINGS_PEER_GRANT)
          )
            throw new CanopyOperationError({
              kind: 'permission_denied',
              message:
                'This Cowork settings change is unavailable on this host.',
              retry: { kind: 'never' },
            });
          return guarded(COWORK, params, context, async (handlers) =>
            handlers[COWORK](params, context),
          );
        },
        // No daemon caller has Electron's lifecycle principals; the marker stands in.
        [CREATE]: async (params, context) => {
          if (
            !context.caller.grants.includes(DAEMON_COWORK_SETTINGS_PEER_GRANT)
          )
            throw new CanopyOperationError({
              kind: 'permission_denied',
              message: 'Creating a Cowork project is unavailable on this host.',
              details: { reason: 'caller-refused' },
              retry: { kind: 'never' },
            });
          const selection = context.metadata.temporaryRepositorySelection;
          if (selection) {
            if (
              !context.caller.grants.includes('core.workspace.repository.write')
            )
              throw new CanopyOperationError({
                kind: 'permission_denied',
                message: 'Repository selection requires the desktop peer.',
                retry: { kind: 'never' },
              });
            if (
              !binding.temporaryCreate ||
              !params.temporary ||
              params.source.kind !== 'local_repository' ||
              params.source.workspaceKind !== 'multi_repo' ||
              params.source.rootGrantId !== selection.grantId ||
              Object.keys(params).some(
                (field) =>
                  !['name', 'source', 'temporary', '_meta'].includes(field),
              )
            )
              return unserved();
            const release = await options.guard?.(CREATE, params, context);
            try {
              return await binding.temporaryCreate(params, selection, context);
            } catch (error) {
              throw toCoreLifecycleWireError(
                CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS[CREATE],
                'core.workspace',
                error,
              );
            } finally {
              if (release) release();
            }
          }
          const { name, source, creationToken, revision } = params;
          const fields = Object.entries(params)
            .filter(([field, value]) => !SERVED.has(field) && value !== false)
            .map(([field]) => field);
          if (source.kind !== 'empty' || source.workspaceKind !== 'cowork')
            fields.push('source');
          if (fields.length > 0)
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message: fields.includes('source')
                ? 'Only an empty Cowork project is created on this host.'
                : `This host does not serve ${fields.join(', ')}.`,
              details: { reason: 'unserved', fields },
              retry: { kind: 'never' },
            });
          if (creationToken !== undefined && revision !== TOKEN_REVISION)
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              message: `creationToken needs revision ${TOKEN_REVISION}.`,
              retry: { kind: 'never' },
            });
          const idempotencyKey = context.metadata.idempotencyKey;
          if (!idempotencyKey)
            throw new Error('An idempotency key is required.');
          const release = await options.guard?.(CREATE, params, context);
          try {
            const created = await binding.coworkCreate({
              name,
              ...(creationToken !== undefined && { creationToken }),
              idempotencyKey,
              signal: context.signal,
              dispatched: () => context.markDispatched?.(),
              caller: w5DaemonReceiptCaller(
                context.caller.principalId,
                'chat_project_create',
              ),
            });
            // The token goes back unchanged, to a revision 3 caller only.
            const token =
              revision === TOKEN_REVISION ? created.creationToken : undefined;
            const workspace = {
              workspaceId: created.workspaceId,
              name: created.name,
              temporary: false,
              repositories: [],
              ...(token !== undefined && { creationToken: token }),
            };
            return {
              workspace: { ...workspace, kind: 'cowork' as const },
              operation: null,
            };
          } catch (error) {
            throw toCoreLifecycleWireError(
              CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS[CREATE],
              'core.workspace',
              error,
            );
          } finally {
            if (release) release();
          }
        },
        [ASSIGN_GROUP]: (params, context) =>
          fenced(ASSIGN_GROUP, params, context, (handlers) =>
            handlers[ASSIGN_GROUP](params, context),
          ),
        [CREATE_GROUP]: (params, context) =>
          fenced(CREATE_GROUP, params, context, (handlers) =>
            handlers[CREATE_GROUP](params, context),
          ),
        [UPDATE_GROUP]: (params, context) =>
          fenced(UPDATE_GROUP, params, context, (handlers) =>
            handlers[UPDATE_GROUP](params, context),
          ),
        [UNGROUP]: (params, context) =>
          fenced(UNGROUP, params, context, (handlers) =>
            handlers[UNGROUP](params, context),
          ),
        [MOVE_ITEM]: (params, context) =>
          fenced(MOVE_ITEM, params, context, (handlers) =>
            handlers[MOVE_ITEM](params, context),
          ),
        [MOVE_GROUP]: (params, context) =>
          fenced(MOVE_GROUP, params, context, (handlers) =>
            handlers[MOVE_GROUP](params, context),
          ),
        [WORK_ENTRY_REORDER]: (params, context) =>
          fenced(WORK_ENTRY_REORDER, params, context, (handlers) => {
            const reorder = handlers[WORK_ENTRY_REORDER];
            return reorder ? reorder(params, context) : unserved();
          }),
        [WORK_ENTRY_UPDATE]: (params, context) =>
          fenced(WORK_ENTRY_UPDATE, params, context, (handlers) => {
            const update = handlers[WORK_ENTRY_UPDATE];
            return update ? update(params, context) : unserved();
          }),
      },
      streams: {},
    },
    // `core.worktree.update` revisions 2 and 3 (with the reconcile), CAN-9912;
    // `core.workspace.cowork.update` revision 3 (the baseline), CAN-10387,
    // and 4 (legacy account refs), CAN-10590.
    // `core.workspace.create` revision 3 (the creation token), CAN-9912.
    // `core.workspace.plugins.update` revision 3 (legacy account refs, with
    // the account list), CAN-10590.
    // `core.workEntry.update` revision 2 (title and status, not only the
    // pin), CAN-9912.
    schemaRevisions: {
      [CREATE]: TOKEN_REVISION,
      ...(workEntryHost && {
        [WORK_ENTRY_UPDATE]: WORK_ENTRY_UPDATE_FULL_PATCH_REVISION,
      }),
      ...(options.accountMcpRefs && {
        [PLUGINS]: CORE_WORKSPACE_PLUGINS_UPDATE_ACCOUNT_MCP_REFS_REVISION,
      }),
      ...(readGrouping
        ? CORE_WORKTREE_UPDATE_SCHEMA_REVISIONS
        : { [UPDATE]: CORE_WORKTREE_UPDATE_HOST_FIELDS_REVISION }),
      ...(coworkUpdateRevision !== undefined && {
        [COWORK]: coworkUpdateRevision,
      }),
    },
  });
}
