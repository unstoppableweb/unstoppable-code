import { createHash, randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import type { W5RevisionEligibility } from '@canopy/core-runtime/node/w5/commit-log/eligibility';
import {
  CoreWorkspaceCoworkUpdateParamsSchema,
  CoreWorkspaceCoworkUpdateResultSchema,
  CoreWorkspaceRetentionUpdateParamsSchema,
  CoreWorkspaceRetentionUpdateResultSchema,
  CoreWorkspacePluginsUpdateParamsSchema,
  CoreWorkspacePluginsUpdateResultSchema,
  CORE_WORKTREE_UPDATE_GROUP_RECONCILE_REVISION,
  CORE_WORKTREE_UPDATE_HOST_FIELDS_REVISION,
  CoreWorktreeReorderParamsSchema,
  CoreWorktreeUpdateParamsSchema,
  MUTATION_FENCE_RESERVED_WORKSPACE_IDS,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CoreWorkspaceCoworkUpdateResult,
  type CoreWorkspaceRetentionUpdateResult,
  type CoreWorkspacePluginsUpdateResult,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import { isDaemonRoutableWindowCaller } from '../canopy-runtime/daemon-routable-caller';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { isWritableScope } from './read-only-scope';
import {
  WorktreeUpdateRefusedError,
  type WorktreeUpdateRefusal,
} from '@canopy/core-runtime/node/worktree/update-policy';

/**
 * The W5 settings saves Electron main sends to the daemon (CAN-9912, W5
 * PR-B): `core.worktree.update`, `core.worktree.reorder` and
 * `core.workspace.retention.update`. Since CAN-5761 the daemon is the only
 * process that applies `worktree_list` and `workspace_manifest`; this moves
 * the decision too. The daemon's hosted settings module serves them to this
 * app's proven peer only.
 *
 * Only the local window's own saves are sent, on main's own session. Once
 * selected, a latched daemon or one found unreachable before the send is
 * refused as unavailable (`same_request`) instead of falling back in process.
 * A host that isn't selected, a daemon that doesn't offer the operation (or
 * lacks the proven-peer marker for retention), or a save that cannot be put on
 * the wire still keeps the save in process. Nothing runs in process after a
 * send: a lost answer is refused as "may have completed", so one save is
 * never decided twice.
 */

/**
 * Which hosts send worktree and retention saves to the daemon: every host
 * since CAN-9905. Windows main is the proven peer of the daemon it spawned
 * there too (CAN-5771 D19), so its session holds `core.worktree.write` and
 * the retention marker. A desktop that only attached holds neither; those
 * saves stay in process before anything is sent. Plugin selection is
 * separate below and fails closed without the required grant.
 */
export const DAEMON_WORKTREE_SETTINGS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const RETENTION_OPERATION = 'core.workspace.retention.update';
/** Offered only to the launching desktop's proven peer (core.worktree.write). */
const PEER_ONLY_OPERATION = 'core.worktree.update';

export const DAEMON_WORKTREE_SETTINGS_OPERATIONS = [
  'core.worktree.update',
  'core.worktree.reorder',
  'core.workspace.retention.update',
  'core.workspace.plugins.update',
] as const;

/**
 * Which hosts send Cowork settings saves to the daemon (CAN-9912). Enabled on
 * macOS, Linux and Windows (`win32: true`): every spawned daemon receives
 * main's owner credential, so main is its proven peer and holds
 * `core.workspace.cowork.write`. A selected save never falls back in process:
 * an unreachable daemon is refused with `unavailable` and
 * `retry: { kind: 'same_idempotency_key' }`.
 */
export const DAEMON_COWORK_SETTINGS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** CAN-9912: owner credentials now also prove Windows desktop peers. */
export const DAEMON_PLUGIN_DEFAULTS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const DAEMON_COWORK_SETTINGS_OPERATIONS = [
  'core.workspace.cowork.update',
] as const;

/** A code project's sidebar group writes (CAN-9912 B-1), with the same route. */
export const DAEMON_SIDEBAR_GROUP_OPERATIONS = [
  'core.sidebar.group.create',
  'core.sidebar.group.assign',
  'core.sidebar.group.update',
  'core.sidebar.group.ungroup',
  'core.sidebar.group.item.move',
  'core.sidebar.group.move',
] as const;
export type DaemonSidebarGroupOperation =
  (typeof DAEMON_SIDEBAR_GROUP_OPERATIONS)[number];

export type DaemonWorktreeSettingsOperation =
  | (typeof DAEMON_WORKTREE_SETTINGS_OPERATIONS)[number]
  | (typeof DAEMON_COWORK_SETTINGS_OPERATIONS)[number]
  | DaemonSidebarGroupOperation;

export interface DaemonWorktreeSettingsClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<
    ElectronDaemonClient['manifest'],
    'has' | 'schemaRevisions'
  >;
}

export interface DaemonWorktreeSettingsRouteOptions {
  /** Test-only; production reads the host's platform. */
  readonly platform?: PlatformOperatingSystem | null;
  /** False while the daemon is latched unreachable: no attach is tried. */
  readonly reachable?: () => boolean;
  /** Main's own session; throws an unreachable daemon as such. */
  readonly session: () => Promise<DaemonWorktreeSettingsClient>;
  readonly pluginsSession?: () => Promise<DaemonWorktreeSettingsClient>;
  /** Why an error means no daemon was reached, or null. */
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
  /**
   * The row's revision as main's `core.worktree.get` read classifies it
   * (DP-1); `null` when the list has no such row. Read before each send of
   * `core.worktree.update`, whose wire requires one.
   */
  readonly readWorktreeRevision: (
    workspaceId: string,
    worktreeId: string,
  ) => Promise<W5RevisionEligibility | null>;
  /** After a save the daemon took or may have applied: refresh main's view. */
  readonly afterSave?: (
    save: DaemonWorktreeSettingsSave,
  ) => void | Promise<void>;
  /** Called with each routed save's settlement, so shutdown can wait for it. */
  readonly track?: (pending: Promise<unknown>) => void;
}

/** The files a routed save may have written. */
export interface DaemonWorktreeSettingsSave {
  readonly operation: DaemonWorktreeSettingsOperation;
  readonly workspaceId: string;
}

/** One typed send of an operation on a session, with its call options. */
export type DaemonWorktreeSettingsCall = Call;
type Call = (
  client: DaemonWorktreeSettingsClient,
  options: {
    readonly signal: AbortSignal;
    readonly metadata: { readonly idempotencyKey: string };
  },
) => Promise<unknown>;

export interface DaemonWorktreeSettingsRoute {
  readonly coworkSelected: boolean;
  /** A sent save's answer, or `null` when the save stays in process. */
  send(
    save: DaemonWorktreeSettingsSave,
    prepare: (
      client: DaemonWorktreeSettingsClient,
    ) => Promise<Call | null> | Call | null,
    idempotencyKey?: string,
  ): Promise<{ readonly result: unknown } | null>;
  /**
   * Strict daemon send for selected saves (CAN-9912 `core.workspace.cowork.update`):
   * never falls back in process on a selected platform. An unreachable daemon
   * or lost reply throws a typed `unavailable` error with `same_idempotency_key`.
   */
  sendStrict(
    save: DaemonWorktreeSettingsSave,
    prepare: (
      client: DaemonWorktreeSettingsClient,
    ) => Promise<Call | null> | Call | null,
  ): Promise<{ readonly result: unknown } | null>;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function payloadOf(error: unknown): CanopyErrorPayload | null {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : null;
}

function refusalReason(payload: CanopyErrorPayload): string | undefined {
  const details = payload.details;
  return details !== null &&
    typeof details === 'object' &&
    !Array.isArray(details) &&
    typeof details.reason === 'string'
    ? details.reason
    : undefined;
}

function mayHaveCompleted(
  idempotencyKey: string,
  sameKey = false,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      'This change may have been saved. Check the project before trying again.',
    details: { idempotencyKey },
    retry: sameKey
      ? { kind: 'same_idempotency_key' }
      : { kind: 'after_refresh', resource: 'workspaces' },
  });
}

/**
 * Main's own pre-send refusal for worktree settings and archive retention
 * saves (CAN-9913 PR 7.11ah). It never crosses the wire, so the operations'
 * declared codes don't list it. The IPC boundary presents it as
 * `external.background_service_unavailable`.
 */
export const WORKTREE_SETTINGS_DAEMON_UNAVAILABLE_CODE =
  'core.worktree.settings.daemonUnavailable';

function daemonUnavailable(
  reason: BackgroundServiceUnreachableReason | 'latched',
  idempotencyKey?: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    ...(idempotencyKey === undefined && {
      code: WORKTREE_SETTINGS_DAEMON_UNAVAILABLE_CODE,
    }),
    message: 'The background service is unavailable. Try again.',
    details:
      idempotencyKey === undefined
        ? { reason, effects: 'none' }
        : { idempotencyKey, reason },
    retry:
      idempotencyKey === undefined
        ? { kind: 'same_request' }
        : { kind: 'same_idempotency_key' },
  });
}

/**
 * The kinds the daemon's settings commands refuse with before deciding. The
 * client's own cancelled, deadline and internal errors, and an unavailable or
 * exhausted host, leave the outcome unknown.
 */
const DEFINITE_REFUSAL_KINDS: ReadonlySet<CanopyErrorPayload['kind']> = new Set(
  [
    'invalid_argument',
    'unauthenticated',
    'permission_denied',
    'not_found',
    'already_exists',
    'conflict',
    'failed_precondition',
    'capability_unavailable',
  ],
);

/**
 * Reasons the daemon's settings commands and their addressing refuse with
 * before any decision (`worktree-settings.ts`, `guarded-wire-errors.ts`),
 * whatever retry the wire suggests: an unreadable list is `unavailable` with
 * a same-key retry, yet nothing was written.
 */
const PRE_DECISION_REASONS: ReadonlySet<string> = new Set([
  'read-only-scope',
  'invalid-patch',
  'invalid-request',
  'not-found',
  'worktrees-unavailable',
  'configuration-unavailable',
  'cowork_workspace',
  'activity_unavailable',
  'index-unavailable',
  'duplicate-workspace',
  'scope-unavailable',
]);

function isDefiniteRefusal(payload: CanopyErrorPayload): boolean {
  const reason = refusalReason(payload);
  if (reason !== undefined && PRE_DECISION_REASONS.has(reason)) return true;
  return (
    DEFINITE_REFUSAL_KINDS.has(payload.kind) &&
    payload.retry.kind !== 'same_idempotency_key'
  );
}

/** A stale revision: refused before deciding, so a fresh read may resend. */
function isRevisionConflict(payload: CanopyErrorPayload): boolean {
  return (
    payload.kind === 'conflict' &&
    typeof payload.code === 'string' &&
    payload.code.endsWith('.revisionConflict')
  );
}

/** Constructing the route makes no daemon contact. */
export function createDaemonWorktreeSettingsRoute(
  options: DaemonWorktreeSettingsRouteOptions,
): DaemonWorktreeSettingsRoute & {
  readonly readWorktreeRevision: DaemonWorktreeSettingsRouteOptions['readWorktreeRevision'];
} {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const selected =
    platform !== null && DAEMON_WORKTREE_SETTINGS_PLATFORMS[platform] === true;
  const coworkSelected =
    platform !== null && DAEMON_COWORK_SETTINGS_PLATFORMS[platform] === true;
  async function openSession(
    acquire: () => Promise<DaemonWorktreeSettingsClient>,
    onUnavailable: (
      reason: BackgroundServiceUnreachableReason | 'latched',
    ) => CanopyOperationError,
    failAll = false,
  ): Promise<DaemonWorktreeSettingsClient> {
    if (options.reachable?.() === false) throw onUnavailable('latched');
    try {
      return await acquire();
    } catch (error) {
      if (failAll) throw onUnavailable('host_unavailable');
      const reason = options.unreachableReason(error);
      if (reason === null) throw error;
      options.onFallback?.(reason);
      throw onUnavailable(reason);
    }
  }
  async function dispatch(
    save: DaemonWorktreeSettingsSave,
    client: DaemonWorktreeSettingsClient,
    call: Call,
    key: string,
    onUncertain: () => CanopyOperationError,
  ): Promise<{ readonly result: unknown }> {
    let result: unknown;
    try {
      result = await call(client, {
        signal: client.signal,
        metadata: { idempotencyKey: key },
      });
    } catch (error) {
      const payload = payloadOf(error);
      // A typed refusal decided nothing; it keeps its payload.
      if (payload !== null && isDefiniteRefusal(payload))
        throw new CanopyOperationError(payload);
      await options.afterSave?.(save);
      throw onUncertain();
    }
    await options.afterSave?.(save);
    return { result };
  }
  return {
    coworkSelected,
    readWorktreeRevision: options.readWorktreeRevision,
    send(save, prepare, idempotencyKey) {
      const plugins = save.operation === 'core.workspace.plugins.update';
      const key = idempotencyKey ?? randomUUID();
      const pluginsSelected =
        platform !== null && DAEMON_PLUGIN_DEFAULTS_PLATFORMS[platform];
      if (plugins ? !pluginsSelected : !selected) return Promise.resolve(null);
      const unavailable = (): CanopyOperationError =>
        new CanopyOperationError({
          kind: 'unavailable',
          message:
            "Couldn't save default plugins because the background service is unavailable. Try again.",
          details: { idempotencyKey: key },
          retry: { kind: 'same_idempotency_key' },
        });
      const pending = (async (): Promise<{
        readonly result: unknown;
      } | null> => {
        const client = await openSession(
          plugins
            ? (options.pluginsSession ?? options.session)
            : options.session,
          (reason) => (plugins ? unavailable() : daemonUnavailable(reason)),
          plugins || save.operation.startsWith('core.sidebar.group.'),
        );
        // A daemon without W5 events serves none of these.
        if (!client.manifest.has('operations', save.operation)) {
          if (plugins)
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message:
                "Couldn't save default plugins with this background service. Update the app and try again.",
              retry: { kind: 'never' },
            });
          return null;
        }
        // The daemon offers the retention save to any core.workspace.write
        // holder and checks the proven peer's marker only after the send. The
        // worktree update, from the same module, is offered to that peer
        // alone, so without it this session is no peer (a desktop that only
        // attached, as on a Windows reopen): keep the save in process.
        if (
          save.operation === RETENTION_OPERATION &&
          !client.manifest.has('operations', PEER_ONLY_OPERATION)
        )
          return null;
        const call = await prepare(client);
        // The save can't be put on the wire (no revision to send): kept.
        if (call === null) return null;
        // A fresh key per send: a lost answer is reported, never resent.
        return dispatch(save, client, call, key, () =>
          plugins
            ? new CanopyOperationError({
                kind: 'unavailable',
                message:
                  "This change may have been saved. Check the project's default plugins before trying again.",
                details: { idempotencyKey: key },
                retry: { kind: 'same_idempotency_key' },
              })
            : mayHaveCompleted(key),
        );
      })();
      options.track?.(pending);
      return pending;
    },
    sendStrict(save, prepare) {
      if (!coworkSelected) return Promise.resolve(null);
      const pending = (async (): Promise<{
        readonly result: unknown;
      } | null> => {
        const key = randomUUID();
        const client = await openSession(options.session, (reason) =>
          daemonUnavailable(reason, key),
        );
        if (!client.manifest.has('operations', save.operation))
          throw new CanopyOperationError({
            kind: 'capability_unavailable',
            message: 'This Cowork settings change is unavailable on this host.',
            details: { operation: save.operation },
            retry: { kind: 'never' },
          });
        const call = await prepare(client);
        if (call === null) return null;
        return dispatch(save, client, call, key, () =>
          mayHaveCompleted(key, true),
        );
      })();
      options.track?.(pending);
      return pending;
    },
  };
}

/**
 * Settings' setDefaults save only. Once selected, even attach or manifest
 * failures are typed refusals. An explicit retry retains its caller's key;
 * neither an unknown outcome nor a keyed retry can decide in process.
 */
export async function routeWorkspacePluginDefaultsUpdate(
  request: {
    workspaceId: string;
    expectedRevision?: number;
    idempotencyKey?: string;
    change: unknown;
  },
  caller: CanopyCallerDescriptor,
  prepare: () => Promise<string>,
): Promise<CoreWorkspacePluginsUpdateResult | null> {
  const route = active;
  if (
    !route ||
    !isDaemonRoutableWindowCaller(caller) ||
    !isWritableScope(request.workspaceId) ||
    MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(request.workspaceId)
  )
    return null;
  const key = request.idempotencyKey ?? randomUUID();
  const params = CoreWorkspacePluginsUpdateParamsSchema.safeParse({
    workspaceId: request.workspaceId,
    ...(request.expectedRevision !== undefined && {
      expectedRevision: request.expectedRevision,
    }),
    change: request.change,
    _meta: { idempotencyKey: key },
  });
  if (!params.success)
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message:
        "Couldn't save these default plugins. Choose the plugins again and try saving.",
      retry: { kind: 'never' },
    });
  const identity = createHash('sha256')
    .update(
      JSON.stringify([
        caller.principalId,
        caller.clientInstanceId,
        request.workspaceId,
        request.expectedRevision,
        request.idempotencyKey,
        params.data.change,
      ]),
    )
    .digest('hex');
  const held = pluginDefaultAttempts.get(identity);
  if (!held && pluginDefaultAttempts.size >= 128)
    throw new CanopyOperationError({
      kind: 'resource_exhausted',
      message:
        "Couldn't save default plugins while earlier saves are unresolved. Check those projects and try again.",
      retry: { kind: 'after_refresh', resource: 'workspaces' },
    });
  const attempt: { key: string; preimage?: string } = held ?? { key };
  pluginDefaultAttempts.set(identity, attempt);
  const settle = (): void => {
    if (pluginDefaultAttempts.get(identity) === attempt)
      pluginDefaultAttempts.delete(identity);
  };
  try {
    const sent = await route.send(
      {
        operation: 'core.workspace.plugins.update',
        workspaceId: request.workspaceId,
      },
      async () => {
        // Reusing an uncertain save's key also reuses its prepared preimage:
        // a replay must not rerun normalization against newer defaults.
        attempt.preimage ??= await prepare();
        const pluginDefaultsPreimage = attempt.preimage;
        return async (
          client,
          options,
        ): Promise<CoreWorkspacePluginsUpdateResult> =>
          CoreWorkspacePluginsUpdateResultSchema.parse(
            await client.instruction(
              'core.workspace.plugins.update',
              {
                ...params.data,
                _meta: { ...params.data._meta, idempotencyKey: attempt.key },
              },
              {
                ...options,
                metadata: { ...options.metadata, pluginDefaultsPreimage },
              },
            ),
          );
      },
      attempt.key,
    );
    settle();
    return sent === null
      ? null
      : CoreWorkspacePluginsUpdateResultSchema.parse(sent.result);
  } catch (error) {
    if (payloadOf(error)?.retry.kind !== 'same_idempotency_key') settle();
    throw error;
  }
}

type RegisteredRoute = ReturnType<typeof createDaemonWorktreeSettingsRoute>;
let active: RegisteredRoute | null = null;
/** Uncertain settings saves retain their keys until the same window retries. */
const pluginDefaultAttempts = new Map<
  string,
  { key: string; preimage?: string }
>();

/** Composition owns the route; an older registration cannot clear a newer one. */
export function registerDaemonWorktreeSettingsRoute(
  route: RegisteredRoute,
): () => void {
  pluginDefaultAttempts.clear();
  active = route;
  return (): void => {
    if (active === route) {
      active = null;
      pluginDefaultAttempts.clear();
    }
  };
}

/**
 * Whether a save may take the route: the local window's own, unkeyed, for a
 * writable workspace the daemon's fence does not reserve. Everything else,
 * including a keyed retry, keeps its in-process call and its own refusals.
 */
function routable(
  caller: CanopyCallerDescriptor | undefined,
  workspaceId: string,
  idempotencyKey: string | undefined,
): boolean {
  return (
    active !== null &&
    idempotencyKey === undefined &&
    isDaemonRoutableWindowCaller(caller) &&
    isWritableScope(workspaceId) &&
    !MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(workspaceId)
  );
}

const WORKTREE_REFUSALS: readonly WorktreeUpdateRefusal[] = [
  'read-only-scope',
  'invalid-patch',
  'not-found',
  'worktrees-unavailable',
];

function isWorktreeRefusal(
  reason: string | undefined,
): reason is WorktreeUpdateRefusal {
  return WORKTREE_REFUSALS.some((refusal) => refusal === reason);
}

/** A worktree refusal as the in-process boundary types it. */
function worktreeRefusal(error: unknown): unknown {
  const payload = payloadOf(error);
  const reason = payload ? refusalReason(payload) : undefined;
  if (payload && isWorktreeRefusal(reason))
    return new WorktreeUpdateRefusedError(reason, payload.message);
  return error;
}

/** The most sends of one save whose revision went stale before it landed. */
export const DAEMON_WORKTREE_UPDATE_ATTEMPTS = 3;

/** A row revision `core.worktree.update` may send, or null to stay in process. */
function sendableRevision(
  eligibility: W5RevisionEligibility | null,
): number | null {
  if (eligibility === null) return null;
  if (eligibility.status === 'eligible') return eligibility.revision;
  // A verified row with no committed revision: the commit log takes only 0.
  return eligibility.reason === 'no-revision' ? 0 : null;
}

/**
 * `core.worktree.update`: true when the daemon took the save. The wire
 * requires the row's revision (DP-1), which the in-process projection never
 * checked, so main reads it just before each send; a revision that went
 * stale in between (another row field changed) is refused before deciding
 * and resent from a fresh read, up to `DAEMON_WORKTREE_UPDATE_ATTEMPTS`.
 * A save naming `expectedCreatedAt` or `worktreeOrder` (schema revision 2,
 * CAN-9912) is sent only to a daemon that advertises the revision, which
 * decides both with the patch; an older daemon keeps it in process. A save
 * changing `branchGroupingOverride` (schema revision 3) is sent only to a
 * daemon that reconciles the sidebar group sidecar whenever a save changes a
 * branch stack, as main's registry reconciler does; an older daemon, and a
 * Bot project (whose sidecar the daemon cannot place), keep it in process.
 */
export async function routeWorktreeUpdate(
  request: {
    workspaceId: string;
    worktreeId: string;
    patch: Record<string, unknown>;
    expectedRevision?: number;
    expectedCreatedAt?: string;
    worktreeOrder?: readonly string[];
    idempotencyKey?: string;
  },
  caller: CanopyCallerDescriptor | undefined,
): Promise<boolean> {
  const route = active;
  if (!route || !routable(caller, request.workspaceId, request.idempotencyKey))
    return false;
  const { workspaceId, worktreeId, expectedCreatedAt, worktreeOrder } = request;
  const grouping = request.patch.branchGroupingOverride !== undefined;
  if (grouping && isBotProjectId(workspaceId)) return false;
  const required = grouping
    ? CORE_WORKTREE_UPDATE_GROUP_RECONCILE_REVISION
    : expectedCreatedAt !== undefined || worktreeOrder !== undefined
      ? CORE_WORKTREE_UPDATE_HOST_FIELDS_REVISION
      : 1;
  const build = (
    expectedRevision: number,
  ): ReturnType<typeof CoreWorktreeUpdateParamsSchema.safeParse> =>
    CoreWorktreeUpdateParamsSchema.safeParse({
      scope: { workspaceId },
      worktreeId,
      expectedRevision,
      ...(expectedCreatedAt !== undefined && { expectedCreatedAt }),
      ...(worktreeOrder !== undefined && { worktreeOrder }),
      patch: request.patch,
      // The schema requires a key; the client replaces `_meta` with the
      // route's own call metadata, so this one only validates the shape.
      _meta: { idempotencyKey: randomUUID() },
    });
  if (!build(request.expectedRevision ?? 0).success) return false;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const sent = await route.send(
        { operation: 'core.worktree.update', workspaceId },
        async (client) => {
          // A daemon that predates revision 2 would refuse the fields, and
          // one before revision 3 would not reconcile the sidebar groups.
          if (
            (client.manifest.schemaRevisions?.get('core.worktree.update') ??
              1) < required
          )
            return null;
          const revision =
            request.expectedRevision ??
            sendableRevision(
              await route.readWorktreeRevision(workspaceId, worktreeId),
            );
          if (revision === null) return null;
          const params = build(revision);
          if (!params.success) return null;
          const call: Call = (client, options) =>
            client.instruction('core.worktree.update', params.data, options);
          return call;
        },
      );
      return sent !== null;
    } catch (error) {
      const payload = payloadOf(error);
      if (
        payload !== null &&
        isRevisionConflict(payload) &&
        request.expectedRevision === undefined &&
        attempt < DAEMON_WORKTREE_UPDATE_ATTEMPTS
      )
        continue;
      throw worktreeRefusal(error);
    }
  }
}

/** `core.worktree.reorder`: true when the daemon took the move. */
export async function routeWorktreeMove(
  request: {
    workspaceId: string;
    activeWorktreeId: string;
    overWorktreeId: string;
    expectedRevision?: number;
    idempotencyKey?: string;
  },
  caller: CanopyCallerDescriptor | undefined,
): Promise<boolean> {
  const route = active;
  if (!route || !routable(caller, request.workspaceId, request.idempotencyKey))
    return false;
  const params = CoreWorktreeReorderParamsSchema.safeParse({
    workspaceId: request.workspaceId,
    activeWorktreeId: request.activeWorktreeId,
    overWorktreeId: request.overWorktreeId,
    ...(request.expectedRevision !== undefined && {
      expectedRevision: request.expectedRevision,
    }),
    _meta: { idempotencyKey: randomUUID() },
  });
  if (!params.success) return false;
  try {
    const sent = await route.send(
      { operation: 'core.worktree.reorder', workspaceId: request.workspaceId },
      (): Call => (client, options) =>
        client.instruction('core.worktree.reorder', params.data, options),
    );
    return sent !== null;
  } catch (error) {
    throw worktreeRefusal(error);
  }
}

// Only a known residual scope may continue in process. Once admitted, a
// missing route or older daemon cannot authorize a second writer.
export async function routeSidebarGroupWrite(
  operation: DaemonSidebarGroupOperation,
  workspaceId: string,
  admit: () => Promise<boolean>,
  call: DaemonWorktreeSettingsCall,
): Promise<{ readonly result: unknown } | null> {
  if (
    !isWritableScope(workspaceId) ||
    MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(workspaceId) ||
    !(await admit())
  )
    return null;
  const sent = await active?.send({ operation, workspaceId }, () => call);
  if (!sent) throw daemonUnavailable('host_unavailable');
  return sent;
}

/**
 * The retention refusals, by the reason the wire publishes
 * (`guarded-wire-errors.ts`), as `workspace-retention.ts` names them.
 */
const RETENTION_REFUSALS: Readonly<Record<string, RetentionRefusal>> = {
  'invalid-patch': 'invalid-patch',
  'not-found': 'not-found',
  cowork_workspace: 'unsupported-for-cowork',
  retention_busy: 'retention-busy',
  'configuration-unavailable': 'configuration-unavailable',
};

export type RetentionRefusal =
  | 'invalid-patch'
  | 'not-found'
  | 'unsupported-for-cowork'
  | 'retention-busy'
  | 'configuration-unavailable';

/**
 * `core.workspace.retention.update`: the daemon's decided outcome, or `null`
 * when the save stays in process. `refused` types a refusal as the
 * in-process boundary does.
 */
export async function routeWorkspaceRetentionUpdate(
  request: {
    workspaceId: string;
    patch: {
      archiveRetentionDays: number | null;
      autoArchiveDays?: number | null;
      autoArchiveDeleteBranch?: boolean;
    };
    expectedRevision?: number;
    idempotencyKey?: string;
  },
  caller: CanopyCallerDescriptor | undefined,
  refused: (reason: RetentionRefusal, message: string) => Error,
): Promise<CoreWorkspaceRetentionUpdateResult | null> {
  const route = active;
  if (!route || !routable(caller, request.workspaceId, request.idempotencyKey))
    return null;
  const params = CoreWorkspaceRetentionUpdateParamsSchema.safeParse({
    workspaceId: request.workspaceId,
    ...(request.expectedRevision !== undefined && {
      expectedRevision: request.expectedRevision,
    }),
    patch: request.patch,
    _meta: { idempotencyKey: randomUUID() },
  });
  if (!params.success) return null;
  try {
    const sent = await route.send(
      {
        operation: 'core.workspace.retention.update',
        workspaceId: request.workspaceId,
      },
      // Parsed inside the send, so a malformed answer to a save the daemon
      // applied is refused as "may have been saved".
      (): Call => async (client, options) =>
        CoreWorkspaceRetentionUpdateResultSchema.parse(
          await client.instruction(
            'core.workspace.retention.update',
            params.data,
            options,
          ),
        ),
    );
    return sent === null
      ? null
      : CoreWorkspaceRetentionUpdateResultSchema.parse(sent.result);
  } catch (error) {
    const payload = payloadOf(error);
    const reason = payload ? refusalReason(payload) : undefined;
    const typed = reason === undefined ? undefined : RETENTION_REFUSALS[reason];
    if (payload && typed) throw refused(typed, payload.message);
    throw error;
  }
}

export type CoworkSettingsRefusal =
  | 'invalid-request'
  | 'not-found'
  | 'index-unavailable'
  | 'configuration-unavailable'
  | 'activity-unavailable';

const COWORK_REFUSALS: Readonly<Record<string, CoworkSettingsRefusal>> = {
  'invalid-request': 'invalid-request',
  'not-found': 'not-found',
  'index-unavailable': 'index-unavailable',
  'configuration-unavailable': 'configuration-unavailable',
  activity_unavailable: 'activity-unavailable',
};

/** Whether a local window's Cowork settings save is selected for the daemon. */
export function isDaemonCoworkSettingsRoutable(
  caller: CanopyCallerDescriptor | undefined,
  workspaceId: string,
  idempotencyKey?: string,
): boolean {
  return (
    active !== null &&
    active.coworkSelected &&
    routable(caller, workspaceId, idempotencyKey)
  );
}

/**
 * `core.workspace.cowork.update`: the daemon's decided outcome, or `null`
 * when the host is unselected, the caller is not routable, or the wire schema
 * cannot carry the request. Once selected and routable, an unreachable daemon
 * or lost reply throws a typed `unavailable` error with `same_idempotency_key`
 * and never falls back in process (CAN-9912).
 */
export async function routeCoworkSettingsUpdate(
  request: {
    workspaceId: string;
    expectedRevision?: number;
    idempotencyKey?: string;
    /** Runs pre-decision host effects once the daemon session is ready. */
    prepareSettings: () => Promise<Record<string, unknown>>;
  },
  caller: CanopyCallerDescriptor | undefined,
  refused: (reason: CoworkSettingsRefusal, message: string) => Error,
): Promise<CoreWorkspaceCoworkUpdateResult | null> {
  const route = active;
  if (!route || !routable(caller, request.workspaceId, request.idempotencyKey))
    return null;
  try {
    const sent = await route.sendStrict(
      {
        operation: 'core.workspace.cowork.update',
        workspaceId: request.workspaceId,
      },
      async () => {
        const settings = await request.prepareSettings();
        const params = CoreWorkspaceCoworkUpdateParamsSchema.safeParse({
          workspaceId: request.workspaceId,
          ...(request.expectedRevision !== undefined && {
            expectedRevision: request.expectedRevision,
          }),
          settings,
          _meta: { idempotencyKey: randomUUID() },
        });
        if (!params.success) return null;
        const call: Call = async (client, options) =>
          CoreWorkspaceCoworkUpdateResultSchema.parse(
            await client.instruction(
              'core.workspace.cowork.update',
              params.data,
              options,
            ),
          );
        return call;
      },
    );
    return sent === null
      ? null
      : CoreWorkspaceCoworkUpdateResultSchema.parse(sent.result);
  } catch (error) {
    const payload = payloadOf(error);
    const reason = payload ? refusalReason(payload) : undefined;
    const typed = reason === undefined ? undefined : COWORK_REFUSALS[reason];
    if (payload && typed) throw refused(typed, payload.message);
    throw error;
  }
}
