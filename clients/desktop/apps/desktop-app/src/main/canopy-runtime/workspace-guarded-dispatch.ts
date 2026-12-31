import { randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CORE_WORKSPACE_COWORK_UPDATE_ACCOUNT_MCP_REFS_REVISION,
  CORE_WORKSPACE_PLUGINS_UPDATE_ACCOUNT_MCP_REFS_REVISION,
  CoreWorkspaceCoworkUpdateParamsSchema,
  CoreWorkspaceHooksUpdateParamsSchema,
  CoreWorkspacePluginsUpdateParamsSchema,
  CoreWorktreeHooksSetPausedParamsSchema,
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
import type { HookInputMap } from '@canopy/desktop-shared/hooks';
import {
  setWorktreeHooksPaused,
  updateWorkspaceHooks,
  type WorkspaceHooksChange,
  type WorkspaceHooksUpdateRequest,
  type WorktreeHooksSetPausedOutcome,
  type WorktreeHooksSetPausedRequest,
} from '../lib/workspace-script-hook-settings';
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

/*
 * #11 retention is no projection: only the daemon decides it (CAN-4414),
 * through `routeWorkspaceRetentionUpdate`.
 *
 * The IPC projections of the registered guarded commands (W7b-1b, CAN-5549):
 * #7 hooks, #22 worktree update, #23 move and #26 paused hooks; and (W7b-1c,
 * CAN-5568) #9 plugins and #12 Cowork settings. As the
 * W7a metadata projections do, each dispatches its operation with that
 * operation's grant added for this call and a fresh dispatcher key, and
 * hands the handler the exact host request today's caller makes
 * (its source, its unkeyed `desktop-host:*` decision), which the handler
 * runs unchanged. A keyed request, or one whose params the operation's
 * schema refuses, keeps its in-process call. The params name only what the
 * wire carries, as W7a's mixed Cowork save does for #3: #22's host-only
 * fields and missing revision stay in the host request (CAN-5526, DP-1).
 */

/** The caller with `operation`'s required grants for this call only. */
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

/** A record without its undefined entries, as the wire carries it. */
function defined<T>(
  record: Readonly<Record<string, T | undefined>>,
): Record<string, T> {
  const kept: Record<string, T> = {};
  for (const [key, value] of Object.entries(record))
    if (value !== undefined) kept[key] = value;
  return kept;
}

function wireHooks(
  hooks: HookInputMap | undefined,
): Record<string, unknown> | undefined {
  return hooks === undefined ? undefined : defined(hooks);
}

function wireHooksChange(change: WorkspaceHooksChange): unknown {
  return change.kind === 'replace'
    ? defined({ kind: change.kind, hooks: wireHooks(change.hooks) })
    : {
        kind: change.kind,
        repos: change.repos.map((repo) =>
          defined({ repoId: repo.repoId, hooks: wireHooks(repo.hooks) }),
        ),
      };
}

/** An object without its undefined entries, as the wire carries it. */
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
    // A recommended connector's add is decided by the daemon (CAN-9911);
    // main never projects one, so it keeps the in-process call.
    case 'addMcpAccount':
      return undefined;
  }
}

/**
 * The account a daemon resolving a plugins save's legacy refs is named, or
 * null: `accountId` is the one the save started signed in as.
 */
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

/**
 * A default plugins save's legacy account refs (CAN-10590), or undefined
 * when its normalized selections hold none. A daemon that resolves them is
 * sent `raw` with no wait for main's account list; main canonicalizes them
 * only for one that doesn't, inside the send, where that wait now runs
 * (compatibility debt until CAN-10573). `prepare` binds the canonical
 * selections' preimage.
 */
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

/**
 * The settings route's default-plugins save (CAN-9912). A recommended
 * connector's add on legacy account refs saves through it too, for a daemon
 * below useHere revision 2 (CAN-9911; compatibility debt until CAN-10573).
 */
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

/** #12's settings: the request's Cowork settings fields (A28'(a)). */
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

/** A Cowork save's plugins sent for a project that isn't Cowork (CAN-10226). */
function coworkNotFound(workspaceId: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'core.workspace.notFound',
    message: `Project ${workspaceId} not found.`,
    details: { reason: 'not-found' },
    retry: { kind: 'never' },
  });
}

/**
 * #22's required `expectedRevision` (DP-1) in a projected call, whose host
 * request has none: the handler runs that request, which checks only its own.
 */
const PROJECTED_UNCHECKED_REVISION = 0;

export interface ProjectedWorkspaceGuardedCommands {
  updateHooks(request: WorkspaceHooksUpdateRequest): Promise<void>;
  /** A user change: `setDefaults`, `selectRecommended` or `addMcpAccount`. */
  updatePlugins(
    request: WorkspacePluginsUserChangeRequest,
  ): Promise<WorkspacePluginsUpdateOutcome>;
  /**
   * A Cowork save's settings: `updateCoworkWorkspaceSettings`, which retries
   * a stale-file refusal (W5d2 P2), instead of the unkeyed save.
   */
  updateCoworkSettings(
    request: CoworkSettingsUpdateRequest,
  ): Promise<CoworkSettingsUpdateOutcome>;
  /**
   * Admits a Cowork save's explicit default plugins with nothing sent, and
   * returns its save: only the daemon decides it (CAN-10263), under the
   * workspace queue and archive lock, as the settings part. It records no
   * plugin-defaults telemetry (the Cowork save records its own).
   */
  admitCoworkDefaultPlugins(request: {
    workspaceId: string;
    defaultPluginSelections: ChatTabPluginSelections;
  }): () => Promise<CoreWorkspacePluginsUpdateResult>;
  updateRetention(
    request: WorkspaceRetentionUpdateRequest,
  ): Promise<WorkspaceRetentionUpdateOutcome>;
  /**
   * Projected with them. `expectedCreatedAt` and `worktreeOrder` are sent
   * to a daemon advertising `core.worktree.update` schema revision 2
   * (CAN-9912); in process (an older daemon, a non-window caller, a branch
   * grouping change) they ride in the host request only.
   */
  updateWorktree(request: WorktreeUpdateRequest): Promise<void>;
  moveWorktree(request: WorktreeMoveRequest): Promise<void>;
  setWorktreeHooksPaused(
    request: WorktreeHooksSetPausedRequest,
  ): Promise<WorktreeHooksSetPausedOutcome>;
}

/**
 * The desktop guarded commands, each projected through its operation. Built
 * per request, before any queue it waits in: its saves name the account
 * signed in now as the one their legacy account refs resolve for (CAN-10590).
 */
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
    updateHooks(request) {
      const run = (): Promise<void> =>
        updateWorkspaceHooks(request, undefined, caller);
      const idempotencyKey = randomUUID();
      const params = CoreWorkspaceHooksUpdateParamsSchema.safeParse({
        workspaceId: request.workspaceId,
        ...revision(request),
        change: wireHooksChange(request.change),
        _meta: { idempotencyKey },
      });
      if (request.idempotencyKey !== undefined || !params.success) return run();
      const projection: WorkspaceMetadataProjection<void> = { run };
      return project(
        { 'core.workspace.hooks.update': projection },
        projection,
        () =>
          dispatcher.instruction(
            'core.workspace.hooks.update',
            params.data,
            options('core.workspace.hooks.update', idempotencyKey),
          ),
      );
    },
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
          // Sent raw, so a legacy ref always normalizes the chats: the
          // daemon's list may map it where main's could not (CAN-10590).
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
      // CAN-9912, CAN-9913: a local window's save, keyed or not, is decided
      // only by the daemon, under the workspace queue and archive lock main
      // holds against its own deletions and archive operations. The route's
      // `afterSave` invalidates main's caches before answering; the commit
      // event refreshes them (CAN-10387).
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
      // Any other caller (a Remote Control bridge, S1b) keeps its boundary.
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
        // The preimage binds the type check: the daemon refuses a manifest
        // that changed since. Sent raw, a legacy ref always normalizes the
        // chats (CAN-10590).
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
        // Main canonicalizes only for a daemon that doesn't resolve the
        // refs, inside this hold: its list wait there is compatibility debt.
        const legacy = pluginDefaultsLegacyAccountRefs(
          raw,
          accountId,
          (canonical) => prepare(canonical, false),
        );
        return withCoworkSettingsHold(workspaceId, async () => {
          // As the in-process Cowork writer did; main's index writers wait
          // for this hold, and chats normalize only after it. An unreadable
          // row leaves the index partial, which this refuses.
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
          // The route's `afterSave` invalidates main's caches before this
          // answers; the commit event refreshes them (CAN-10387).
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
      // CAN-4414: decided only by the daemon. The patch keeps the messages
      // the desktop has always shown; the route refuses anything it can't
      // send, and sends under the hold main keeps against its own splits,
      // deletions and archive operations.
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
      // CAN-9912: the local window's own save, decided by the daemon where
      // selected, with `expectedCreatedAt` and `worktreeOrder` (the sidebar
      // save's guard and branch grouping's order) as schema revision 2.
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
      // CAN-9912: the local window's own move, decided by the daemon where
      // selected.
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
    setWorktreeHooksPaused(request) {
      const run = (): Promise<WorktreeHooksSetPausedOutcome> =>
        setWorktreeHooksPaused(request, undefined, caller);
      const idempotencyKey = randomUUID();
      const params = CoreWorktreeHooksSetPausedParamsSchema.safeParse({
        workspaceId: request.workspaceId,
        worktreeId: request.worktreeId,
        ...revision(request),
        change: request.change,
        _meta: { idempotencyKey },
      });
      if (request.idempotencyKey !== undefined || !params.success) return run();
      const projection: WorkspaceMetadataProjection<WorktreeHooksSetPausedOutcome> =
        { run };
      return project(
        { 'core.worktree.hooks.setPaused': projection },
        projection,
        () =>
          dispatcher.instruction(
            'core.worktree.hooks.setPaused',
            params.data,
            options('core.worktree.hooks.setPaused', idempotencyKey),
          ),
      );
    },
  };
}
