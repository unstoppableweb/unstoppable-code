import { createHash, randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import type { W5RevisionEligibility } from '@canopy/core-runtime/node/w5/commit-log/eligibility';
import {
  W5AuthorityUnreachableError,
  W5RecordOverloadedError,
  w5NamedUnreadable,
} from '@canopy/core-runtime/node/w5/file-store';
import { fingerprintW5Parameters } from '@canopy/core-runtime/node/w5/keyed-operation';
import {
  CoreWorkspaceCoworkUpdateParamsSchema,
  CoreWorkspaceCoworkUpdateResultSchema,
  CoreWorkspaceCreateParamsSchema,
  CoreWorkspaceCreateResultSchema,
  CORE_WORKSPACE_CREATE_CREATION_TOKEN_REVISION,
  CoreWorkspaceRetentionUpdateParamsSchema,
  CoreWorkspaceRetentionUpdateResultSchema,
  CoreWorkspacePluginsUpdateParamsSchema,
  CoreWorkspacePluginsUpdateResultSchema,
  CORE_WORKSPACE_COWORK_UPDATE_WORK_ENTRY_BASELINE_REVISION,
  CORE_WORKTREE_UPDATE_GROUP_RECONCILE_REVISION,
  CORE_WORKTREE_UPDATE_HOST_FIELDS_REVISION,
  CoreWorktreePipelineResultsMarkSeenParamsSchema,
  CoreWorktreePipelineResultsMarkSeenResultSchema,
  CoreWorktreeReorderParamsSchema,
  CoreWorktreeUpdateParamsSchema,
  MUTATION_FENCE_RESERVED_WORKSPACE_IDS,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CoreWorkspaceCoworkUpdateResult,
  type CoreWorkspaceRetentionUpdateResult,
  type CoreWorkspacePluginsUpdateParams,
  type CoreWorkspacePluginsUpdateResult,
  type CoreWorktreePipelineResultsMarkSeenResult,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import { isDaemonRoutableWindowCaller } from '../canopy-runtime/daemon-routable-caller';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  daemonSaveUnserved,
  forwardedIdempotencyKey,
  isDaemonIpcSaveSender,
  partlySaved,
  refuseSender,
  WORKSPACE_OUTCOME_EXPIRED_CODE,
} from './daemon-workspace-metadata-route';
import { isWritableScope, READ_ONLY_SCOPE_ERROR } from './read-only-scope';
import { validateId } from './validation';
import { withWorkspaceRetentionHold } from './workspace-retention';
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
 * Only the local window's own worktree saves are sent, on main's own
 * session. Once selected, a latched daemon or one found unreachable before
 * the send is refused as unavailable (`same_request`) instead of falling back
 * in process. A host that isn't selected, a daemon that doesn't offer the
 * operation, or a save that cannot be put on the wire still keeps a worktree
 * save in process. Nothing runs in process after a send: a lost answer is
 * refused as "may have completed", so one save is never decided twice.
 *
 * `core.workspace.retention.update` is daemon-only (CAN-4414, `sendRetention`):
 * a window's or Remote Control bridge's save and a forwarded wire call are
 * sent, and anything the daemon can't take is refused with nothing sent.
 */

/**
 * Which hosts send worktree and retention saves to the daemon: every host
 * since CAN-9905. Windows main is the proven peer of the daemon it spawned
 * there too (CAN-5771 D19), so its session holds `core.worktree.write` and
 * the retention marker. A desktop that only attached holds neither; its
 * worktree saves stay in process and its retention saves are refused, both
 * before anything is sent. Plugin selection is separate below and fails
 * closed without the required grant.
 */
export const DAEMON_WORKTREE_SETTINGS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const RETENTION_OPERATION = 'core.workspace.retention.update';
const PLUGINS_OPERATION = 'core.workspace.plugins.update';
/** Offered only to the launching desktop's proven peer (core.worktree.write). */
const PEER_ONLY_OPERATION = 'core.worktree.update';
const MARK_SEEN_OP = 'core.worktree.pipelineResults.markSeen';
const WORK_ENTRY_REORDER = 'core.workEntry.reorder';
const WORK_ENTRY_UPDATE = 'core.workEntry.update';
const COWORK_CREATE = 'core.workspace.create';
const CONTROL_PLANE_IN_FLIGHT_LIMIT_MESSAGE =
  'Too many requests in flight on this connection.';
const creationTokenSchema = CoreWorkspaceCreateParamsSchema.shape.creationToken;

export const DAEMON_WORKTREE_SETTINGS_OPERATIONS = [
  'core.worktree.update',
  'core.worktree.reorder',
  'core.worktree.pipelineResults.markSeen',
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
  | DaemonSidebarGroupOperation
  | typeof WORK_ENTRY_REORDER
  | typeof WORK_ENTRY_UPDATE
  | 'core.workEntry.create'
  | 'core.workEntry.delete'
  | typeof COWORK_CREATE;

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
  /** Whether the daemon declined the session for now (all busy, or a hold). */
  readonly refused?: (error: unknown) => boolean;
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
  /**
   * After a sent save flagged `mayStampWorkEntries` settles, whether it
   * answered, was lost or was refused (CAN-10387).
   */
  readonly workEntriesMayHaveChanged?: (workspaceId: string) => void;
  /** Called with each routed save's settlement, so shutdown can wait for it. */
  readonly track?: (pending: Promise<unknown>) => void;
  /** The session proxy refused a call before forwarding it (nothing sent). */
  readonly preForwardRefused?: (error: unknown) => boolean;
}

/** The files a routed save may have written. */
export interface DaemonWorktreeSettingsSave {
  readonly operation: DaemonWorktreeSettingsOperation;
  readonly workspaceId: string;
  /**
   * A Cowork save that may turn Auto Delete on: the daemon may have stamped
   * the Work Entries, which rewrites the sidebar groups, even if it then
   * refused the save (CAN-10387).
   */
  readonly mayStampWorkEntries?: boolean;
  /**
   * A Cowork save carrying presets or the default preset: the daemon may have
   * rederived the project's default plugins (CAN-10387).
   */
  readonly mayChangePluginDefaults?: boolean;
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
    fenced?: () => boolean,
  ): Promise<{ readonly result: unknown } | null>;
  /**
   * Strict daemon send of `core.workspace.cowork.update` (CAN-9912, CAN-9913):
   * never falls back in process. An unreachable daemon or lost reply throws a
   * typed `unavailable` error naming `idempotencyKey`, with
   * `same_idempotency_key`; an unselected host or older daemon is refused.
   */
  sendStrict(
    save: DaemonWorktreeSettingsSave,
    prepare: (client: DaemonWorktreeSettingsClient) => Promise<Call> | Call,
    idempotencyKey: string,
  ): Promise<{ readonly result: unknown }>;
  /**
   * The daemon-only send of `core.workspace.retention.update` (CAN-4414):
   * never kept in process. A host that isn't selected, or a daemon that
   * doesn't offer the operation to this app's proven peer, refuses as
   * `capability_unavailable`; a latched or unreachable daemon keeps CAN-9913's
   * refusal; all with nothing sent. A lost answer is refused as "may have been
   * saved". `idempotencyKey` is a wire caller's forwarded key, kept for its
   * same-key retry; an IPC save mints a fresh one.
   */
  sendRetention(
    workspaceId: string,
    call: Call,
    idempotencyKey?: string,
  ): Promise<{ readonly result: unknown }>;
  /** Daemon-only `core.worktree.pipelineResults.markSeen` (CAN-9912). */
  sendPipelineResultsMarkSeen(
    workspaceId: string,
    call: Call,
    idempotencyKey?: string,
  ): Promise<{ readonly result: unknown }>;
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

/**
 * A keyed outage (or a Cowork save's lost answer) carries no operation code,
 * so main marks it itself: the IPC boundary presents it as the outage, never
 * `app.unexpected` (CAN-9913). Its payload, key and retry are unchanged.
 */
function keyedOutage(error: CanopyOperationError): CanopyOperationError {
  return classifyError(error, 'external.background_service_unavailable');
}

/**
 * A lost answer from a save that may have landed and whose copy asks the
 * person to check before trying again: the IPC boundary presents it
 * refresh-first, never `app.unexpected` (CAN-10276). Its payload, key and
 * retry are unchanged.
 */
function lostAnswer(error: CanopyOperationError): CanopyOperationError {
  return classifyError(error, 'external.state_changed');
}

function mayHaveCompleted(
  idempotencyKey: string,
  sameKey = false,
): CanopyOperationError {
  const error = new CanopyOperationError({
    kind: 'unavailable',
    message:
      'This change may have been saved. Check the project before trying again.',
    details: { idempotencyKey },
    retry: sameKey
      ? { kind: 'same_idempotency_key' }
      : { kind: 'after_refresh', resource: 'workspaces' },
  });
  return sameKey ? keyedOutage(error) : error;
}

/**
 * Main's own pre-send refusal for worktree settings and archive retention
 * saves (CAN-9913 PR 7.11ah). It never crosses the wire, so the operations'
 * declared codes don't list it. The IPC boundary presents it as
 * `external.background_service_unavailable`.
 */
export const WORKTREE_SETTINGS_DAEMON_UNAVAILABLE_CODE =
  'core.worktree.settings.daemonUnavailable';

/**
 * A default plugins save the daemon couldn't take: an outage, or busy. A key
 * that was never minted (nothing was sent) asks for the same request again.
 */
function pluginDefaultsUnavailable(
  busy: boolean,
  idempotencyKey?: string,
  cause?: unknown,
): CanopyOperationError {
  const error = new CanopyOperationError(
    {
      kind: 'unavailable',
      message: `Couldn't save default plugins because the background service is ${busy ? 'busy' : 'unavailable'}. Try again.`,
      details:
        idempotencyKey === undefined ? { effects: 'none' } : { idempotencyKey },
      retry:
        idempotencyKey === undefined
          ? { kind: 'same_request' }
          : { kind: 'same_idempotency_key' },
    },
    cause,
  );
  // Every daemon session busy (or a hold) is no outage: the daemon may be
  // healthy and a retry may work, so it presents as retryable.
  return busy
    ? classifyError(error, 'external.service_unavailable')
    : keyedOutage(error);
}

/**
 * A Cowork plugins save's own read (the project list or the project's file),
 * before anything is sent, that couldn't reach the daemon or found it busy:
 * the save's outage or busy refusal (CAN-10263), or `undefined` for any other
 * unreadable read.
 */
export function pluginDefaultsReadRefusal(
  cause: unknown,
): CanopyOperationError | undefined {
  const named = w5NamedUnreadable(cause);
  if (named instanceof W5AuthorityUnreachableError)
    return pluginDefaultsUnavailable(false, undefined, named);
  if (named instanceof W5RecordOverloadedError)
    return pluginDefaultsUnavailable(true, undefined, named);
  return undefined;
}

function daemonUnavailable(
  reason: BackgroundServiceUnreachableReason | 'latched',
  idempotencyKey?: string,
): CanopyOperationError {
  const error = new CanopyOperationError({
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
  return idempotencyKey === undefined ? error : keyedOutage(error);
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

export function isDefiniteRefusal(payload: CanopyErrorPayload): boolean {
  const reason = refusalReason(payload);
  if (reason !== undefined && PRE_DECISION_REASONS.has(reason)) return true;
  // A Work Entry workspace the daemon could not resolve: nothing was written.
  if (payload.code === 'core.workEntry.workspaceUnavailable') return true;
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
  readonly track: DaemonWorktreeSettingsRouteOptions['track'];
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
    onRefused?: () => CanopyOperationError,
    preForwardIsRefusal = false,
  ): Promise<DaemonWorktreeSettingsClient> {
    if (options.reachable?.() === false) throw onUnavailable('latched');
    try {
      return await acquire();
    } catch (error) {
      if (
        onRefused &&
        (options.refused?.(error) === true ||
          (preForwardIsRefusal && options.preForwardRefused?.(error) === true))
      )
        throw onRefused();
      if (failAll) throw onUnavailable('host_unavailable');
      const reason = options.unreachableReason(error);
      if (reason === null) throw error;
      options.onFallback?.(reason);
      throw onUnavailable(reason);
    }
  }
  /**
   * A create the session proxy refused before forwarding it, the daemon's
   * lapsed-lease refusal, or the control plane's pre-dispatch in-flight cap:
   * nothing reached the handler.
   */
  function createUnsent(error: unknown): CanopyOperationError | undefined {
    const payload = payloadOf(error);
    if (
      payload?.kind === 'not_found' &&
      payload.code === undefined &&
      payload.message === DAEMON_LEASE_REQUIRED_MESSAGE
    )
      return daemonUnavailable('connection_lost');
    if (
      payload?.kind === 'resource_exhausted' &&
      payload.code === undefined &&
      payload.retry.kind === 'same_request' &&
      payload.message === CONTROL_PLANE_IN_FLIGHT_LIMIT_MESSAGE
    )
      return daemonUnavailable('host_unavailable');
    return options.preForwardRefused?.(error) === true
      ? daemonUnavailable('host_unavailable')
      : undefined;
  }
  async function dispatch(
    save: DaemonWorktreeSettingsSave,
    client: DaemonWorktreeSettingsClient,
    call: Call,
    key: string,
    onUncertain: () => CanopyOperationError,
    unsent?: (error: unknown) => CanopyOperationError | undefined,
    fenced?: () => boolean,
  ): Promise<{ readonly result: unknown }> {
    const afterSave = save.operation.startsWith('core.workEntry.')
      ? undefined
      : options.afterSave;
    try {
      let result: unknown;
      try {
        result = await call(client, {
          signal: client.signal,
          metadata: { idempotencyKey: key },
        });
      } catch (error) {
        // Refused before it reached the daemon: nothing was sent.
        const refused = unsent?.(error);
        if (refused) throw refused;
        const payload = payloadOf(error);
        // A typed refusal decided nothing; it keeps its payload.
        if (payload !== null && isDefiniteRefusal(payload))
          throw new CanopyOperationError(payload);
        if (!fenced?.()) await afterSave?.(save);
        throw onUncertain();
      }
      if (!fenced?.()) await afterSave?.(save);
      return { result };
    } finally {
      // Whatever the outcome: a revision-3 daemon stamps before it decides,
      // so even a refused save may have rewritten the Work Entries.
      if (save.mayStampWorkEntries === true)
        try {
          options.workEntriesMayHaveChanged?.(save.workspaceId);
        } catch {
          // An observer never replaces the save's own answer or refusal.
        }
    }
  }
  return {
    coworkSelected,
    readWorktreeRevision: options.readWorktreeRevision,
    track: options.track,
    send(save, prepare, idempotencyKey, fenced) {
      const plugins = save.operation === 'core.workspace.plugins.update';
      const key = idempotencyKey ?? randomUUID();
      const pluginsSelected =
        platform !== null && DAEMON_PLUGIN_DEFAULTS_PLATFORMS[platform];
      if (plugins ? !pluginsSelected : !selected) return Promise.resolve(null);
      // Keyed only by the caller's key: a key minted here never reached
      // anyone, so its refusal asks for the same request (as sendRetention).
      const unavailable = (busy = false): CanopyOperationError =>
        pluginDefaultsUnavailable(busy, idempotencyKey);
      const pending = (async (): Promise<{
        readonly result: unknown;
      } | null> => {
        const client = await openSession(
          plugins
            ? (options.pluginsSession ?? options.session)
            : options.session,
          (reason) => (plugins ? unavailable() : daemonUnavailable(reason)),
          plugins || save.operation.startsWith('core.sidebar.group.'),
          plugins
            ? (): CanopyOperationError => unavailable(true)
            : // A create the connection refused (no room, a recovery hold)
              // was never sent: the create route decides what that means.
              save.operation === COWORK_CREATE
              ? (): CanopyOperationError =>
                  daemonUnavailable('host_unavailable')
              : undefined,
          // An open cancelled before anything was forwarded, likewise.
          save.operation === COWORK_CREATE,
        );
        // A daemon without W5 events serves none of these.
        if (!client.manifest.has('operations', save.operation)) {
          if (plugins) {
            const error = new CanopyOperationError({
              kind: 'capability_unavailable',
              message:
                "Couldn't save default plugins with this background service. Update the app and try again.",
              retry: { kind: 'never' },
            });
            unservedPluginDefaults.add(error);
            throw error;
          }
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
        // A lost answer is reported, never resent here. Each presents
        // refresh-first; a code project's default plugins window retry
        // reuses its held key inside main, never shown to the window.
        return dispatch(
          save,
          client,
          call,
          key,
          () => {
            if (!plugins) return lostAnswer(mayHaveCompleted(key));
            const error = lostAnswer(
              new CanopyOperationError({
                kind: 'unavailable',
                message:
                  "This change may have been saved. Check the project's default plugins before trying again.",
                retry: { kind: 'after_refresh', resource: 'workspaces' },
              }),
            );
            heldPluginKeys.add(error);
            return error;
          },
          save.operation === COWORK_CREATE ? createUnsent : undefined,
          fenced,
        );
      })();
      options.track?.(pending);
      return pending;
    },
    sendStrict(save, prepare, key) {
      const pending = (async (): Promise<{ readonly result: unknown }> => {
        const unserved = new CanopyOperationError({
          kind: 'capability_unavailable',
          message: 'This Cowork settings change is unavailable on this host.',
          details: { operation: save.operation },
          retry: { kind: 'never' },
        });
        if (!coworkSelected) throw unserved;
        const client = await openSession(options.session, (reason) =>
          daemonUnavailable(reason, key),
        );
        if (!client.manifest.has('operations', save.operation)) throw unserved;
        const call = await prepare(client);
        return dispatch(save, client, call, key, () =>
          mayHaveCompleted(key, true),
        );
      })();
      options.track?.(pending);
      return pending;
    },
    sendRetention(workspaceId, call, idempotencyKey) {
      const forwarded = idempotencyKey !== undefined;
      const key = idempotencyKey ?? randomUUID();
      // Tracked from here, so shutdown also waits for a session still opening.
      const pending = (async (): Promise<{ readonly result: unknown }> => {
        if (!selected) throw retentionUnserved();
        // An IPC save's own key never reaches its caller: nothing was sent,
        // so the same request may simply be made again.
        const client = await openSession(options.session, (reason) =>
          daemonUnavailable(reason, forwarded ? key : undefined),
        );
        // The daemon offers the retention save to any core.workspace.write
        // holder and checks the proven peer's marker only after the send. The
        // worktree update, from the same module, is offered to that peer
        // alone, so without it this session is no peer (a desktop that only
        // attached, as on a Windows reopen): refused before the send.
        if (
          !client.manifest.has('operations', RETENTION_OPERATION) ||
          !client.manifest.has('operations', PEER_ONLY_OPERATION)
        )
          throw retentionUnserved();
        // The same forwarded key's first attempt still holds its
        // reservation: the daemon's typed answer tells the caller to retry
        // that key, as the in-process decision did (and C1 keeps).
        let inProgress: CanopyErrorPayload | undefined;
        return dispatch(
          { operation: RETENTION_OPERATION, workspaceId },
          client,
          async (session, callOptions) => {
            try {
              return await call(session, callOptions);
            } catch (error) {
              const payload = payloadOf(error);
              if (
                forwarded &&
                payload?.code === 'core.workspace.requestInProgress'
              )
                inProgress = payload;
              throw error;
            }
          },
          key,
          () =>
            inProgress
              ? new CanopyOperationError(inProgress)
              : forwarded
                ? mayHaveCompleted(key, true)
                : // May have saved under a key the caller never sees.
                  lostAnswer(mayHaveCompleted(key)),
        );
      })();
      options.track?.(pending);
      return pending;
    },
    sendPipelineResultsMarkSeen(workspaceId, call, idempotencyKey) {
      const key = idempotencyKey ?? randomUUID();
      const pending = (async (): Promise<{ readonly result: unknown }> => {
        if (!selected) throw retentionUnserved(MARK_SEEN_OP);
        const client = await openSession(options.session, (reason) =>
          daemonUnavailable(reason),
        );
        if (!client.manifest.has('operations', MARK_SEEN_OP))
          throw retentionUnserved(MARK_SEEN_OP);
        return dispatch(
          { operation: MARK_SEEN_OP, workspaceId },
          client,
          call,
          key,
          () => lostAnswer(mayHaveCompleted(key)),
        );
      })();
      options.track?.(pending);
      return pending;
    },
  };
}

/**
 * Nothing was sent: this host or daemon doesn't decide retention saves. The
 * IPC boundary presents the outage, never `app.unexpected` (CAN-10276): a
 * restart lets this app spawn its own daemon and be its proven peer.
 */
function retentionUnserved(
  operation: string = RETENTION_OPERATION,
): CanopyOperationError {
  return classifyError(
    new CanopyOperationError({
      kind: 'capability_unavailable',
      message:
        "Couldn't save this project change with this background service. Update the app and try again.",
      details: { operation },
      retry: { kind: 'never' },
    }),
    'external.background_service_unavailable',
  );
}

/**
 * A plugin defaults save whose selections hold legacy `account:` MCP refs
 * (CAN-10590). A daemon that resolves them is sent the selections as they
 * are, naming the account `account(client)` returns, and main never reads
 * its own account list. Any other gets main's canonical change, computed
 * only then, inside the send (compatibility debt until CAN-10573).
 */
export interface DaemonPluginDefaultsLegacyAccountRefs {
  /** The account signed in when the save's request arrived. */
  readonly startedAs: string | null;
  readonly account: (
    client: DaemonWorktreeSettingsClient,
  ) => Promise<string | null>;
  /** Main's canonical change and its preimage; may wait for main's list. */
  readonly canonicalize: () => Promise<{
    readonly change: unknown;
    readonly prepare: () => Promise<string>;
  }>;
}

/** The change sent and its call metadata, chosen once per session. */
interface PluginDefaultsPayload {
  readonly change: CoreWorkspacePluginsUpdateParams['change'];
  readonly pluginDefaultsPreimage: string;
  readonly expectedCloudAccountId?: string;
}

function invalidPluginDefaults(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message:
      "Couldn't save these default plugins. Choose the plugins again and try saving.",
    retry: { kind: 'never' },
  });
}

type PluginDefaultsChange = CoreWorkspacePluginsUpdateParams['change'];

const PLUGIN_DEFAULTS_CHANGE_SCHEMA =
  CoreWorkspacePluginsUpdateParamsSchema.shape.change;

/**
 * The change as asked, or null when the wire refuses it. A legacy ref's raw
 * list may be over a limit its canonical one, sent to an older daemon, is
 * within (CAN-10590): it is refused only when neither can be sent, which
 * for a list holding legacy refs is known only once main canonicalizes it.
 */
function parseRawPluginDefaultsChange(
  change: unknown,
  legacy: DaemonPluginDefaultsLegacyAccountRefs | undefined,
): PluginDefaultsChange | null {
  const raw = PLUGIN_DEFAULTS_CHANGE_SCHEMA.safeParse(change);
  if (raw.success) return raw.data;
  if (!legacy) throw invalidPluginDefaults();
  return null;
}

/**
 * The daemon gate first: a daemon that resolves the refs gets the raw change
 * with no wait for main's list. Main canonicalizes only for one that doesn't,
 * or when only the canonical change fits the wire.
 */
async function choosePluginDefaultsPayload(
  client: DaemonWorktreeSettingsClient,
  raw: PluginDefaultsChange | null,
  prepare: () => Promise<string>,
  legacy: DaemonPluginDefaultsLegacyAccountRefs | undefined,
): Promise<PluginDefaultsPayload> {
  const account = legacy ? await legacy.account(client) : null;
  if (raw !== null && (!legacy || account !== null))
    return {
      change: raw,
      pluginDefaultsPreimage: await prepare(),
      ...(account !== null && { expectedCloudAccountId: account }),
    };
  if (!legacy) throw invalidPluginDefaults();
  const canonical = await legacy.canonicalize();
  const change = PLUGIN_DEFAULTS_CHANGE_SCHEMA.safeParse(canonical.change);
  if (!change.success) throw invalidPluginDefaults();
  return {
    change: change.data,
    pluginDefaultsPreimage: await canonical.prepare(),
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
  legacyAccountRefs?: DaemonPluginDefaultsLegacyAccountRefs,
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
  const params = CoreWorkspacePluginsUpdateParamsSchema.omit({
    change: true,
  }).safeParse({
    workspaceId: request.workspaceId,
    ...(request.expectedRevision !== undefined && {
      expectedRevision: request.expectedRevision,
    }),
    _meta: { idempotencyKey: key },
  });
  if (!params.success) throw invalidPluginDefaults();
  const raw = parseRawPluginDefaultsChange(request.change, legacyAccountRefs);
  // The request as asked identifies a retry, whichever change it sends. An
  // unkeyed save's legacy refs resolve for the account it started under, so
  // another account's save is another request; a keyed one keeps its key.
  const identity = createHash('sha256')
    .update(
      JSON.stringify([
        caller.principalId,
        caller.clientInstanceId,
        request.workspaceId,
        request.expectedRevision,
        request.idempotencyKey,
        raw ?? request.change,
        ...(request.idempotencyKey === undefined && legacyAccountRefs
          ? [legacyAccountRefs.startedAs]
          : []),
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
  const attempt: PluginDefaultsAttempt = held ?? { key };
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
      async (session) => {
        // Reusing an uncertain save's key also reuses its prepared payload
        // and preimage: a replay must not rerun normalization against newer
        // defaults, nor send another change under the key (CAN-10590). Held
        // before it settles, so an overlapping save under the key awaits it.
        const preparing = (attempt.payload ??= choosePluginDefaultsPayload(
          session,
          raw,
          prepare,
          legacyAccountRefs,
        ));
        let payload: PluginDefaultsPayload;
        try {
          payload = await preparing;
        } catch (error) {
          // Nothing was sent with it: a later send prepares again.
          if (attempt.payload === preparing) delete attempt.payload;
          throw error;
        }
        const { change, pluginDefaultsPreimage, expectedCloudAccountId } =
          payload;
        return async (
          client,
          options,
        ): Promise<CoreWorkspacePluginsUpdateResult> =>
          CoreWorkspacePluginsUpdateResultSchema.parse(
            await client.instruction(
              'core.workspace.plugins.update',
              {
                ...params.data,
                change,
                _meta: { ...params.data._meta, idempotencyKey: attempt.key },
              },
              {
                ...options,
                metadata: {
                  ...options.metadata,
                  pluginDefaultsPreimage,
                  ...(expectedCloudAccountId !== undefined && {
                    expectedCloudAccountId,
                  }),
                },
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
    if (
      payloadOf(error)?.retry.kind !== 'same_idempotency_key' &&
      !(error instanceof CanopyOperationError && heldPluginKeys.has(error))
    )
      settle();
    throw error;
  }
}

/**
 * Admits a window's or Remote Control bridge's explicit default plugins in a
 * Cowork save (`chat-project:update`) with nothing sent, and returns its send:
 * only the daemon decides it (CAN-10263). Nothing runs in process: a sender
 * that is neither is refused as CAN-10226 refuses one; a read-only or
 * reserved project, a route that isn't registered, or a daemon or host that
 * doesn't serve the save, refuse with nothing sent and nothing written.
 *
 * Main holds no key: every send, a resend after a lost reply included, goes
 * under a fresh key and a fresh preimage (`prepare`, which may normalize
 * chats), as the save's presentation part does. The daemon replays a seen
 * key's receipt before any manifest check, so only a fresh key is decided
 * against the manifest it finds.
 */
export function admitCoworkPluginDefaults(
  workspaceId: string,
  caller: CanopyCallerDescriptor | undefined,
): (
  change: unknown,
  prepare: () => Promise<string>,
  legacyAccountRefs?: DaemonPluginDefaultsLegacyAccountRefs,
) => Promise<CoreWorkspacePluginsUpdateResult> {
  if (!isDaemonIpcSaveSender(caller)) throw refuseSender();
  const route = admitDaemonOnlySave(workspaceId);
  return async (change, prepare, legacyAccountRefs) => {
    if (active !== route) throw daemonOnlyRouteNotReady();
    // A placeholder key: the send mints the one on the wire.
    const params = CoreWorkspacePluginsUpdateParamsSchema.omit({
      change: true,
    }).safeParse({
      workspaceId,
      _meta: { idempotencyKey: randomUUID() },
    });
    if (!params.success) throw invalidPluginDefaults();
    const raw = parseRawPluginDefaultsChange(change, legacyAccountRefs);
    let sent: { readonly result: unknown } | null;
    try {
      sent = await route.send(
        { operation: PLUGINS_OPERATION, workspaceId },
        async (session) => {
          const {
            change: sentChange,
            pluginDefaultsPreimage,
            expectedCloudAccountId,
          } = await choosePluginDefaultsPayload(
            session,
            raw,
            prepare,
            legacyAccountRefs,
          );
          return async (
            client,
            options,
          ): Promise<CoreWorkspacePluginsUpdateResult> =>
            CoreWorkspacePluginsUpdateResultSchema.parse(
              await client.instruction(
                PLUGINS_OPERATION,
                {
                  ...params.data,
                  change: sentChange,
                  _meta: {
                    ...params.data._meta,
                    idempotencyKey: options.metadata.idempotencyKey,
                  },
                },
                {
                  ...options,
                  metadata: {
                    ...options.metadata,
                    pluginDefaultsPreimage,
                    ...(expectedCloudAccountId !== undefined && {
                      expectedCloudAccountId,
                    }),
                  },
                },
              ),
            );
        },
      );
    } catch (error) {
      if (
        error instanceof CanopyOperationError &&
        unservedPluginDefaults.has(error)
      )
        throw daemonSaveUnserved(PLUGINS_OPERATION);
      throw error;
    }
    // Admitted above, so only a host that isn't selected answers null.
    if (sent === null) throw daemonSaveUnserved(PLUGINS_OPERATION);
    return CoreWorkspacePluginsUpdateResultSchema.parse(sent.result);
  };
}

type RegisteredRoute = ReturnType<typeof createDaemonWorktreeSettingsRoute>;
let active: RegisteredRoute | null = null;
/** A plugins save's lost answer: a code-project attempt keeps its key. */
const heldPluginKeys = new WeakSet<CanopyOperationError>();
/** A plugins save the daemon doesn't offer, refused before the send. */
const unservedPluginDefaults = new WeakSet<CanopyOperationError>();
interface PluginDefaultsAttempt {
  key: string;
  /** Prepared once per key; every send under the key awaits it. */
  payload?: Promise<PluginDefaultsPayload>;
}
/** Uncertain settings saves retain their keys until the same window retries. */
const pluginDefaultAttempts = new Map<string, PluginDefaultsAttempt>();
interface CoworkSettingsAttempt {
  key: string;
  settings?: Record<string, unknown>;
  /** Prepared for a revision-3 daemon, so main didn't stamp (CAN-10387). */
  baselineLeftToDaemon?: boolean;
  /**
   * The account named when the settings were prepared for a daemon that
   * resolves legacy account refs (CAN-10590); a resend names it again.
   */
  expectedCloudAccountId?: string;
}
/** The same, for Cowork settings saves, with their prepared settings. */
const coworkSettingsAttempts = new Map<string, CoworkSettingsAttempt>();

/**
 * Uncertain Cowork creates keep their key and creation token until the same
 * window resends: the same request, so the daemon replays its receipt.
 */
interface CoworkCreateAttempt {
  readonly key: string;
  readonly creationToken: string;
  readonly createdAt: number;
}
const coworkCreateAttempts = new Map<string, CoworkCreateAttempt>();
/**
 * Identities whose unresolved attempt aged out of `coworkCreateAttempts`:
 * freeing their slot prevents abandoned modals from exhausting the 128-entry
 * cap while refusing retries of that same submission ID as `outcomeExpired`
 * instead of minting a fresh key and duplicating a committed project.
 */
const expiredCoworkCreateIdentities = new Set<string>();
const MAX_EXPIRED_COWORK_CREATE_IDENTITIES = 4_096;
/** Abandoned modal submissions age out after 1 h so they never stall the cap. */
const COWORK_CREATE_ATTEMPT_TTL_MS = 60 * 60 * 1_000;

function pruneExpiredCoworkCreateAttempts(now: number): void {
  for (const [identity, entry] of coworkCreateAttempts) {
    if (now - entry.createdAt >= COWORK_CREATE_ATTEMPT_TTL_MS) {
      coworkCreateAttempts.delete(identity);
      expiredCoworkCreateIdentities.add(identity);
      if (
        expiredCoworkCreateIdentities.size >
        MAX_EXPIRED_COWORK_CREATE_IDENTITIES
      ) {
        const oldest = expiredCoworkCreateIdentities.values().next().value;
        if (oldest !== undefined) expiredCoworkCreateIdentities.delete(oldest);
      }
    }
  }
}
/**
 * Set once app quit begins ({@link closeDaemonCoworkCreates}) or the
 * registered route is withdrawn: a window's create is refused from then on,
 * never sent and never created in process, as an earlier attempt may still
 * be in flight or held (CAN-9912 L6 S2). Admitted creates drain in `track`.
 */
let coworkCreatesClosed = false;

/** App quit has begun: no window's Cowork create is admitted after this. */
export function closeDaemonCoworkCreates(): void {
  coworkCreatesClosed = true;
}

/** Composition owns the route; an older registration cannot clear a newer one. */
export function registerDaemonWorktreeSettingsRoute(
  route: RegisteredRoute,
): () => void {
  pluginDefaultAttempts.clear();
  coworkSettingsAttempts.clear();
  coworkCreateAttempts.clear();
  expiredCoworkCreateIdentities.clear();
  coworkCreatesClosed = false;
  active = route;
  return (): void => {
    if (active === route) {
      active = null;
      // Closed: a queued retry is refused, never sent in process, while an
      // admitted create drains in `drainDaemonCoworkCreates`.
      coworkCreatesClosed = true;
      pluginDefaultAttempts.clear();
      coworkSettingsAttempts.clear();
      // Held create keys stay: a create still in flight past shutdown's
      // bound settles, may have been saved, under its own key.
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

export function workEntryLifecycleRoute(): DaemonWorktreeSettingsRoute {
  if (!active || coworkCreatesClosed) throw daemonOnlyRouteNotReady();
  return active;
}

/** A local window's Work Entry reorder, or null to keep it in process. */
export function routeWorkEntryReorder(
  workspaceId: string,
  call: DaemonWorktreeSettingsCall,
  idempotencyKey: string,
): Promise<{ readonly result: unknown } | null> {
  return (
    active?.send(
      { operation: WORK_ENTRY_REORDER, workspaceId },
      () => call,
      idempotencyKey,
    ) ?? Promise.resolve(null)
  );
}

/**
 * Admission token handed by {@link admitCoworkCreate} to a create admitted
 * before quit: carries the shutdown deadline signal and the settings route
 * that was active at admission so a create waiting in the mutation queue
 * drains whole within the shutdown bound even after admission closes and the
 * route is withdrawn for new requests.
 */
export interface CoworkCreateAdmission {
  readonly signal: AbortSignal;
  readonly admittedRoute: RegisteredRoute | null;
}

export interface RouteCoworkCreateOptions {
  /** Per-submission retry identity minted by the renderer's create flow. */
  readonly submissionId?: string;
  /** Admission captured before entering the mutation queue. */
  readonly admission?: CoworkCreateAdmission;
  /** Aborted if shutdown's drain bound expires while this create is in flight. */
  readonly deadlineSignal?: AbortSignal;
}

/**
 * A local window's empty Cowork project create, `core.workspace.create`
 * revision 3 (CAN-9912 L6 S2): the daemon writes the index entry and the
 * manifest, which keeps this attempt's creation token, then `complete` runs
 * main's post-commit effects for the committed id and token. `complete`
 * answers `null` when the project is authoritatively gone or the id now
 * names another creation; it never runs an effect on that one. `null` keeps
 * the create in process with nothing sent: no route, a non-window caller, an
 * unselected host, a daemon that doesn't offer revision 3 of the create to
 * this app's proven peer, or a blank name (which keeps its existing error).
 * A name over 512 characters or an invalid `submissionId` is refused with
 * nothing sent. A latched or unreachable daemon is refused with nothing sent.
 * A lost answer, an expired receipt, or a `complete` that fails after the
 * commit is "may have been saved".
 *
 * When a `submissionId` is supplied, main keeps that submission's key and
 * token per window, `submissionId` and trimmed name until the outcome is
 * known, so a retry of the same failed submission replays the daemon's
 * receipt instead of creating a second project, while a new submission with
 * the same name mints a fresh create. When `submissionId` is omitted, no key
 * is retained across calls. Once a create is held, it never falls back in
 * process: a held attempt that can't be sent is "may have been saved" too.
 * The key is released when the create and `complete` succeed, when the
 * daemon refuses a fresh attempt before any effect, when its receipt has
 * expired, or when its project is authoritatively gone or replaced. Once app
 * quit begins or the route is withdrawn, new creates are refused; already
 * admitted creates drain whole under their captured route until the shutdown
 * drain bound expires.
 */
export async function routeCoworkCreate<T>(
  name: string,
  caller: CanopyCallerDescriptor,
  complete: (
    workspaceId: string,
    creationToken: string,
    signal?: AbortSignal,
  ) => Promise<T | null>,
  options?: RouteCoworkCreateOptions,
): Promise<{ readonly created: T } | null> {
  if (!isDaemonRoutableWindowCaller(caller)) return null;
  const deadlineSignal = options?.admission?.signal ?? options?.deadlineSignal;
  if (deadlineSignal?.aborted === true)
    throw partlySaved(createShutdownTimeoutError());
  const admitted = options?.admission !== undefined;
  if (!admitted && coworkCreatesClosed) throw coworkCreatesClosedError();
  const route = options?.admission?.admittedRoute ?? active;
  if (!route) return null;
  return sendCoworkCreate(
    route,
    name,
    caller,
    complete,
    options?.submissionId,
    deadlineSignal,
  );
}

interface AdmittedCoworkCreate {
  readonly settled: Promise<void>;
  /**
   * Called if shutdown's drain bound expires while this create is unsettled:
   * aborts its deadline signal to fence late effects, settles the caller's
   * promise immediately as "may have been saved", and leaves any held key
   * intact.
   */
  readonly expire: () => void;
}

/**
 * Admits one whole chat project create, routed or in process, from any
 * caller: refused before entering the mutation queue once app quit begins or
 * the route is withdrawn, and otherwise handed to shutdown's drain, so W5
 * never closes under a create already admitted (CAN-9912 L6 S2). Captures the
 * active settings route at admission so a create waiting in the mutation
 * queue drains whole even if shutdown starts before its queue turn arrives.
 * If the shutdown drain bound expires first, the caller settles immediately
 * as "may have been saved" and `admission.signal` aborts to fence late
 * effects.
 */
export function admitCoworkCreate<T>(
  work: (admission: CoworkCreateAdmission) => Promise<T>,
): Promise<T> {
  if (coworkCreatesClosed) return Promise.reject(coworkCreatesClosedError());
  const deadline = new AbortController();
  const admission: CoworkCreateAdmission = {
    signal: deadline.signal,
    admittedRoute: active,
  };
  let expired = false;
  let resolveOuter!: (value: T) => void;
  let rejectOuter!: (reason: unknown) => void;
  const outer = new Promise<T>((resolve, reject) => {
    resolveOuter = resolve;
    rejectOuter = reject;
  });
  let pending: Promise<T>;
  try {
    pending = work(admission);
  } catch (error) {
    return Promise.reject(
      error instanceof Error ? error : new Error(String(error)),
    );
  }
  const settled = pending.then(
    (value) => {
      admittedCoworkCreates.delete(entry);
      if (!expired) resolveOuter(value);
    },
    (error: unknown) => {
      admittedCoworkCreates.delete(entry);
      if (!expired) rejectOuter(error);
    },
  );
  const entry: AdmittedCoworkCreate = {
    settled,
    expire: (): void => {
      if (expired) return;
      expired = true;
      admittedCoworkCreates.delete(entry);
      deadline.abort();
      rejectOuter(partlySaved(createShutdownTimeoutError()));
    },
  };
  admittedCoworkCreates.add(entry);
  return outer;
}

/** Whole chat project creates admitted and not yet settled. */
const admittedCoworkCreates = new Set<AdmittedCoworkCreate>();

/**
 * Shutdown's own bound for admitted chat project creates, longer than the
 * other routed saves' drain: a create's post-commit effects follow the
 * daemon's commit, so cutting it short leaves a committed project without
 * them. Still bounded, so a hung daemon can't hold quit open.
 */
export const COWORK_CREATE_SHUTDOWN_DRAIN_MS = 10_000;

/**
 * Closes admission and waits, at most `boundMs`, for every admitted create
 * to settle. Any create still unsettled at the bound is expired immediately:
 * its deadline signal aborts to fence late post-commit effects, its held key
 * stays intact, and its caller settles as "may have been saved". Answers how
 * many creates were expired at the bound.
 */
export async function drainDaemonCoworkCreates(
  boundMs: number = COWORK_CREATE_SHUTDOWN_DRAIN_MS,
): Promise<number> {
  closeDaemonCoworkCreates();
  if (admittedCoworkCreates.size === 0) return 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    Promise.allSettled(
      [...admittedCoworkCreates].map((entry) => entry.settled),
    ).then(() => true),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), boundMs);
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);
  if (settled) return 0;
  const remaining = [...admittedCoworkCreates];
  for (const entry of remaining) entry.expire();
  return remaining.length;
}

/** Input validation refusal that survives stable IPC classification. */
export function coworkCreateInputError(message: string): CanopyOperationError {
  return classifyError(
    new CanopyOperationError({
      kind: 'invalid_argument',
      message,
      details: { reason: 'invalid-request' },
      retry: { kind: 'never' },
    }),
    'input.not_accepted',
  );
}

/**
 * Validates a `chat-project:create` IPC payload at ingress before caller
 * classification or route selection, so local windows, Remote Control bridges,
 * and no-route callers enforce the same name-length and submissionId bounds.
 */
export function validateCoworkCreateRequest(req: unknown): void {
  if (typeof req !== 'object' || req === null)
    throw coworkCreateInputError('Project name is required.');
  const name: unknown = Reflect.get(req, 'name');
  if (typeof name !== 'string')
    throw coworkCreateInputError('Project name is required.');
  if (name.trim().length > 512)
    throw coworkCreateInputError(
      'Project name must be 512 characters or fewer.',
    );
  const submissionId: unknown = Reflect.get(req, 'submissionId');
  if (
    submissionId !== undefined &&
    (typeof submissionId !== 'string' ||
      !creationTokenSchema.safeParse(submissionId).success)
  )
    throw coworkCreateInputError('Invalid project creation request.');
}

async function sendCoworkCreate<T>(
  route: RegisteredRoute,
  name: string,
  caller: CanopyCallerDescriptor,
  complete: (
    workspaceId: string,
    creationToken: string,
    signal?: AbortSignal,
  ) => Promise<T | null>,
  submissionId: string | undefined,
  deadlineSignal: AbortSignal | undefined,
): Promise<{ readonly created: T } | null> {
  if (
    submissionId !== undefined &&
    !creationTokenSchema.safeParse(submissionId).success
  )
    throw coworkCreateInputError('Invalid project creation request.');
  const trimmed = name.trim();
  // Blank name keeps its existing in-process "Project name is required".
  if (trimmed.length === 0) return null;
  // A name over the wire's 512-char limit is refused rather than falling back
  // to the in-process writer.
  if (trimmed.length > 512)
    throw coworkCreateInputError(
      'Project name must be 512 characters or fewer.',
    );
  const now = Date.now();
  pruneExpiredCoworkCreateAttempts(now);
  const identity =
    submissionId === undefined
      ? null
      : createHash('sha256')
          .update(
            JSON.stringify([
              caller.principalId,
              caller.clientInstanceId,
              submissionId,
              trimmed,
            ]),
          )
          .digest('hex');
  if (identity !== null && expiredCoworkCreateIdentities.has(identity))
    throw partlySaved(
      new CanopyOperationError({
        kind: 'failed_precondition',
        code: WORKSPACE_OUTCOME_EXPIRED_CODE,
        message:
          "Couldn't confirm whether the project was created. Refresh your projects before trying again.",
        retry: { kind: 'after_refresh', resource: 'workspaces' },
      }),
    );
  const held =
    identity === null ? undefined : coworkCreateAttempts.get(identity);
  const attempt: CoworkCreateAttempt = held ?? {
    key: randomUUID(),
    creationToken: randomUUID(),
    createdAt: now,
  };
  const params = CoreWorkspaceCreateParamsSchema.safeParse({
    name: trimmed,
    source: { kind: 'empty', workspaceKind: 'cowork' },
    temporary: false,
    creationToken: attempt.creationToken,
    revision: CORE_WORKSPACE_CREATE_CREATION_TOKEN_REVISION,
    _meta: { idempotencyKey: attempt.key },
  });
  if (!params.success) return null;
  if (
    identity !== null &&
    held === undefined &&
    coworkCreateAttempts.size >= 128
  )
    throw new CanopyOperationError({
      kind: 'resource_exhausted',
      message:
        "Couldn't create the project while earlier creates are unresolved. Check your projects and try again.",
      retry: { kind: 'after_refresh', resource: 'workspaces' },
    });
  if (identity !== null) coworkCreateAttempts.set(identity, attempt);
  const settle = (): void => {
    if (identity !== null && coworkCreateAttempts.get(identity) === attempt)
      coworkCreateAttempts.delete(identity);
  };
  let sent: { readonly result: unknown } | null;
  try {
    sent = await route.send(
      // No workspace exists yet; `afterSave` dirties the index for a create.
      { operation: COWORK_CREATE, workspaceId: '' },
      (client) =>
        // Revision 3 carries the token: an older daemon keeps it in process.
        // Offered to a desktop that only attached too; its module refuses it.
        client.manifest.has('operations', PEER_ONLY_OPERATION) &&
        (client.manifest.schemaRevisions?.get(COWORK_CREATE) ?? 0) >=
          CORE_WORKSPACE_CREATE_CREATION_TOKEN_REVISION
          ? (session, callOptions): Promise<unknown> =>
              session.instruction(
                COWORK_CREATE,
                params.data,
                deadlineSignal === undefined
                  ? callOptions
                  : {
                      ...callOptions,
                      signal: AbortSignal.any([
                        callOptions.signal,
                        deadlineSignal,
                      ]),
                    },
              )
          : null,
      attempt.key,
      deadlineSignal === undefined
        ? undefined
        : (): boolean => deadlineSignal.aborted,
    );
  } catch (error) {
    // Shutdown's drain bound expired while this create was in flight: keep any
    // held key and never classify as unsent.
    if (deadlineSignal?.aborted) throw partlySaved(error);
    const payload = payloadOf(error);
    // The receipt expired: the create completed, its project is listed.
    if (payload?.code === 'core.workspace.outcomeExpired') {
      settle();
      throw partlySaved(error);
    }
    // A resend's own failure, refusals included, says nothing about the
    // earlier attempt, which may have created the project: the window
    // refreshes before a resubmit, and the key stays held.
    if (held !== undefined) throw partlySaved(error);
    // Refused before deciding, or never sent: no project came of this key.
    if (
      payload !== null &&
      (isDefiniteRefusal(payload) ||
        (payload.kind === 'unavailable' &&
          payload.retry.kind === 'same_request'))
    ) {
      settle();
      throw error;
    }
    // The send's own lost answer: the project may exist. Any other failure
    // keeps its own answer and the key.
    throw payload?.kind === 'unavailable' &&
      payload.retry.kind === 'after_refresh' &&
      isRecordWith(payload.details, attempt.key)
      ? partlySaved(error)
      : error;
  }
  // A late reply arriving after shutdown's drain bound expired is fenced:
  // keep any held key and run no post-commit effects during teardown.
  if (deadlineSignal?.aborted) throw partlySaved(createShutdownTimeoutError());
  if (sent === null) {
    // Nothing was sent. An earlier attempt that may have been never
    // falls back in process: that could create a second project.
    if (held !== undefined) throw partlySaved(createUnresolvedError());
    settle();
    // Quit began while the session opened: never created in process.
    if (coworkCreatesClosed) throw coworkCreatesClosedError();
    return null;
  }
  try {
    const { workspace } = CoreWorkspaceCreateResultSchema.parse(sent.result);
    if (workspace === null) throw new Error('The project was not created.');
    // The receipt is for this attempt only: its token comes back unchanged.
    if (workspace.creationToken !== attempt.creationToken)
      throw new Error('The create answered with another creation token.');
    // Main writes the home under this id: only a safe project id is taken.
    validateId(workspace.workspaceId, 'workspaceId');
    const created = await complete(
      workspace.workspaceId,
      attempt.creationToken,
      deadlineSignal,
    );
    // Shutdown's drain bound expired while post-commit readback/effects ran:
    // keep any held key and never return success during teardown.
    if (deadlineSignal?.aborted) throw createShutdownTimeoutError();
    // Authoritatively gone, or replaced by another creation: not this
    // attempt's project any more, so a new create may follow.
    settle();
    if (created === null)
      throw new Error('The created project is no longer listed.');
    return { created };
  } catch (error) {
    throw partlySaved(error);
  }
}

function createUnresolvedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "Couldn't finish creating this project with this background service. Check your projects and try again.",
    details: { reason: 'create-unresolved' },
    retry: { kind: 'after_refresh', resource: 'workspaces' },
  });
}

function createShutdownTimeoutError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "Couldn't finish creating this project before the app closed. Check your projects and try again.",
    details: { reason: 'shutdown-drain-bound' },
    retry: { kind: 'after_refresh', resource: 'workspaces' },
  });
}

export function coworkCreatesClosedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    // Classified as the background service's outage for the renderer.
    code: WORKTREE_SETTINGS_DAEMON_UNAVAILABLE_CODE,
    message: "Couldn't create the project while the app is closing.",
    details: { reason: 'shutting-down', effects: 'none' },
    // Nothing was sent; the code classifies only with this retry.
    retry: { kind: 'same_request' },
  });
}

function isRecordWith(details: unknown, idempotencyKey: string): boolean {
  return (
    details !== null &&
    typeof details === 'object' &&
    'idempotencyKey' in details &&
    details.idempotencyKey === idempotencyKey
  );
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

export interface WorkspaceRetentionSendRequest {
  workspaceId: string;
  patch: {
    archiveRetentionDays: number | null;
    autoArchiveDays?: number | null;
    autoArchiveDeleteBranch?: boolean;
  };
  expectedRevision?: number;
  /** A wire caller's forwarded key (`forwardedIdempotencyKey`). */
  idempotencyKey?: string;
}

/**
 * Main's own checks before a daemon-only send (retention, a Cowork save's
 * default plugins): the workspace is writable and not one the daemon's fence
 * reserves, and the route is registered. A refusal here sends nothing.
 */
function admitDaemonOnlySave(workspaceId: string): RegisteredRoute {
  if (!isWritableScope(workspaceId))
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      message: READ_ONLY_SCOPE_ERROR,
      details: { reason: 'read-only-scope' },
      retry: { kind: 'never' },
    });
  if (MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(workspaceId))
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: `Project ${workspaceId} can't be changed this way.`,
      details: { reason: 'invalid-request' },
      retry: { kind: 'never' },
    });
  if (active === null) throw daemonOnlyRouteNotReady();
  return active;
}

/**
 * No route takes daemon-only saves now (not yet registered, or shut down).
 * Nothing was sent, so the IPC boundary presents the outage, never
 * `app.unexpected` (CAN-10276).
 */
function daemonOnlyRouteNotReady(): CanopyOperationError {
  return classifyError(
    new CanopyOperationError({
      kind: 'unavailable',
      message:
        "Couldn't save this project change because the background service isn't ready. Try again.",
      retry: { kind: 'after_refresh', resource: 'workspaces' },
    }),
    'external.background_service_unavailable',
  );
}

/**
 * The forwarded keys whose retention attempt in main hasn't settled, each
 * with its params' fingerprint as the daemon's receipt takes it
 * (`{ workspaceId, patch }`, without `expectedRevision`).
 */
const retentionAttempts = new Map<string, string>();

/**
 * A same-key retry overlapping its first attempt in main, answered as the
 * daemon's receipt store answers it (`guarded-wire-errors.ts`): in progress
 * for the same params, less the reservation id main never sees; a reused key
 * for other params.
 */
function retentionOverlap(sameParams: boolean): CanopyOperationError {
  return new CanopyOperationError(
    sameParams
      ? {
          kind: 'unavailable',
          code: 'core.workspace.requestInProgress',
          message: 'This request is still in progress.',
          retry: { kind: 'same_idempotency_key' },
        }
      : {
          kind: 'conflict',
          code: 'core.workspace.idempotencyKeyReused',
          message: 'This request was already completed with different details.',
          retry: { kind: 'never' },
        },
  );
}

/**
 * `core.workspace.retention.update`, decided only by the daemon (CAN-4414).
 * Sent under the retention lease and archive lock main holds against its own
 * splits, deletions and archive operations, which still run in this process.
 * `refused` types a decided refusal as the IPC boundary presents it; a wire
 * caller omits it and receives the daemon's own payload.
 */
export async function sendWorkspaceRetentionUpdate(
  request: WorkspaceRetentionSendRequest,
  refused?: (reason: RetentionRefusal, message: string) => Error,
): Promise<CoreWorkspaceRetentionUpdateResult> {
  const { workspaceId } = request;
  validateId(workspaceId, 'workspaceId');
  const route = admitDaemonOnlySave(workspaceId);
  const params = CoreWorkspaceRetentionUpdateParamsSchema.safeParse({
    workspaceId,
    ...(request.expectedRevision !== undefined && {
      expectedRevision: request.expectedRevision,
    }),
    patch: request.patch,
    // The schema requires a key; the client replaces `_meta` with the
    // route's own call metadata, so this one only validates the shape.
    _meta: { idempotencyKey: randomUUID() },
  });
  if (!params.success) {
    const message = "This project change isn't valid. Check it and try again.";
    throw (
      refused?.('invalid-patch', message) ??
      new CanopyOperationError({
        kind: 'invalid_argument',
        message,
        details: { reason: 'invalid-patch' },
        retry: { kind: 'never' },
      })
    );
  }
  const key = request.idempotencyKey;
  // Refused, not awaited: a waiting retry could send after its caller's
  // deadline, so the write would land on a call reported as failed.
  if (key !== undefined) {
    const fingerprint = fingerprintW5Parameters({
      workspaceId,
      patch: params.data.patch,
    });
    const inFlight = retentionAttempts.get(key);
    if (inFlight !== undefined)
      throw retentionOverlap(inFlight === fingerprint);
    retentionAttempts.set(key, fingerprint);
  }
  try {
    return await withWorkspaceRetentionHold(workspaceId, async () => {
      // Shutdown drains only the sends it saw; one still waiting for the
      // hold when the route went away is refused, unsent.
      if (active !== route) throw daemonOnlyRouteNotReady();
      const sent = await route.sendRetention(
        workspaceId,
        // Parsed inside the send, so a malformed answer to a save the daemon
        // applied is refused as "may have been saved".
        async (client, options) =>
          CoreWorkspaceRetentionUpdateResultSchema.parse(
            await client.instruction(
              'core.workspace.retention.update',
              params.data,
              options,
            ),
          ),
        key,
      );
      return CoreWorkspaceRetentionUpdateResultSchema.parse(sent.result);
    });
  } catch (error) {
    const payload = payloadOf(error);
    const reason = payload ? refusalReason(payload) : undefined;
    const typed = reason === undefined ? undefined : RETENTION_REFUSALS[reason];
    if (refused && payload && typed) throw refused(typed, payload.message);
    throw error;
  } finally {
    if (key !== undefined) retentionAttempts.delete(key);
  }
}

/**
 * A window's or Remote Control bridge's `workspace:set-archive-retention`
 * save, sent on main's own session; any other caller is refused unsent. A
 * keyed save's key is scoped to the caller's principal, as a wire caller's is.
 */
export function routeWorkspaceRetentionUpdate(
  request: WorkspaceRetentionSendRequest,
  caller: CanopyCallerDescriptor | undefined,
  refused: (reason: RetentionRefusal, message: string) => Error,
): Promise<CoreWorkspaceRetentionUpdateResult> {
  if (!isDaemonIpcSaveSender(caller))
    return Promise.reject(
      new CanopyOperationError({
        kind: 'permission_denied',
        message: "This project change can't be made from here.",
        retry: { kind: 'never' },
      }),
    );
  const { idempotencyKey, ...save } = request;
  return sendWorkspaceRetentionUpdate(
    idempotencyKey === undefined
      ? save
      : {
          ...save,
          idempotencyKey: forwardedIdempotencyKey(caller, idempotencyKey),
        },
    refused,
  );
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

/**
 * `core.workspace.cowork.update` for a local window's save (CAN-9913): only
 * the daemon decides it. Main has admitted the save and refused a read-only
 * or reserved workspace. A route that isn't registered is `unavailable` with
 * nothing sent; a save the wire can't carry is refused as `invalid-request`;
 * an unreachable daemon or lost reply is `unavailable` with
 * `same_idempotency_key`. A keyed save is sent with the caller's own key; an
 * unkeyed one whose outcome is uncertain keeps its key and prepared settings
 * until the same window resends it, as default plugin saves do.
 */
export async function routeCoworkSettingsUpdate(
  request: {
    workspaceId: string;
    expectedRevision?: number;
    idempotencyKey?: string;
    /** The admitted settings, as identity for an unkeyed retry. */
    settings: Record<string, unknown>;
    /**
     * Runs pre-decision host effects once the daemon session is ready, told
     * whether that daemon stamps the Work Entry baseline (revision 3) and
     * which account it resolves legacy account refs for (revision 4,
     * CAN-10590; null: main canonicalizes them). Its effects must be safe to
     * rerun: a resend reruns them for an older daemon.
     */
    prepareSettings: (daemon: {
      readonly stampsWorkEntryBaseline: boolean;
      readonly resolvesAccountMcpRefsFor: string | null;
    }) => Promise<Record<string, unknown>>;
    /** The account `client`'s daemon resolves legacy refs for, or null. */
    readonly accountMcpRefsAccount?: (
      client: DaemonWorktreeSettingsClient,
    ) => Promise<string | null>;
    /**
     * Set only when the presets hold legacy account refs (CAN-10590): the
     * account signed in when the request arrived, which they resolve for.
     */
    readonly legacyAccountRefs?: { readonly startedAs: string | null };
  },
  caller: CanopyCallerDescriptor,
  refused: (reason: CoworkSettingsRefusal, message: string) => Error,
): Promise<CoreWorkspaceCoworkUpdateResult> {
  const route = active;
  if (!route)
    throw daemonUnavailable('host_unavailable', request.idempotencyKey);
  const identity = createHash('sha256')
    .update(
      JSON.stringify([
        caller.principalId,
        caller.clientInstanceId,
        request.workspaceId,
        request.expectedRevision,
        request.idempotencyKey,
        request.settings,
        // As plugin defaults: another account's unkeyed save of the same
        // legacy refs is another request; a keyed one keeps its key.
        ...(request.idempotencyKey === undefined && request.legacyAccountRefs
          ? [request.legacyAccountRefs.startedAs]
          : []),
      ]),
    )
    .digest('hex');
  const held = coworkSettingsAttempts.get(identity);
  if (!held && coworkSettingsAttempts.size >= 128)
    throw new CanopyOperationError({
      kind: 'resource_exhausted',
      message:
        "Couldn't save project settings while earlier saves are unresolved. Check those projects and try again.",
      retry: { kind: 'after_refresh', resource: 'workspaces' },
    });
  const attempt: CoworkSettingsAttempt = held ?? {
    key: request.idempotencyKey ?? randomUUID(),
  };
  /** Nothing was sent, but an earlier send may have committed: keep the key. */
  let resendPrepareFailed = false;
  coworkSettingsAttempts.set(identity, attempt);
  const settle = (): void => {
    if (coworkSettingsAttempts.get(identity) === attempt)
      coworkSettingsAttempts.delete(identity);
  };
  try {
    const sent = await route.sendStrict(
      {
        operation: 'core.workspace.cowork.update',
        workspaceId: request.workspaceId,
        mayStampWorkEntries:
          request.settings.autoArchiveDays !== undefined &&
          request.settings.autoArchiveDays !== null,
        mayChangePluginDefaults:
          request.settings.presets !== undefined ||
          request.settings.defaultPresetId !== undefined,
      },
      async (client) => {
        const stampsWorkEntryBaseline =
          (client.manifest.schemaRevisions?.get(
            'core.workspace.cowork.update',
          ) ?? 1) >= CORE_WORKSPACE_COWORK_UPDATE_WORK_ENTRY_BASELINE_REVISION;
        // A resent key replays its first settings, and names the account its
        // first attempt named: an older daemon then keeps the refs as sent,
        // and the chats stay normalized as that attempt left them.
        if (attempt.settings === undefined) {
          const account =
            (await request.accountMcpRefsAccount?.(client)) ?? null;
          attempt.settings = await request.prepareSettings({
            stampsWorkEntryBaseline,
            resolvesAccountMcpRefsFor: account,
          });
          attempt.baselineLeftToDaemon = stampsWorkEntryBaseline;
          if (account !== null) attempt.expectedCloudAccountId = account;
        } else if (attempt.baselineLeftToDaemon && !stampsWorkEntryBaseline) {
          // The daemon changed between attempts and this one won't stamp: rerun
          // the host effects for main's stamp, keeping the first settings.
          // The first attempt's chat normalization stands: the rerun doesn't
          // redo CAN-10590's conservative one.
          try {
            await request.prepareSettings({
              stampsWorkEntryBaseline,
              resolvesAccountMcpRefsFor: null,
            });
          } catch (error) {
            resendPrepareFailed = true;
            throw error;
          }
          attempt.baselineLeftToDaemon = false;
        }
        const params = CoreWorkspaceCoworkUpdateParamsSchema.safeParse({
          workspaceId: request.workspaceId,
          ...(request.expectedRevision !== undefined && {
            expectedRevision: request.expectedRevision,
          }),
          settings: attempt.settings,
          _meta: { idempotencyKey: attempt.key },
        });
        if (!params.success)
          throw refused(
            'invalid-request',
            "These project settings can't be saved. Check them and try again.",
          );
        const { expectedCloudAccountId } = attempt;
        const call: Call = async (client, options) =>
          CoreWorkspaceCoworkUpdateResultSchema.parse(
            await client.instruction(
              'core.workspace.cowork.update',
              params.data,
              expectedCloudAccountId === undefined
                ? options
                : {
                    ...options,
                    metadata: { ...options.metadata, expectedCloudAccountId },
                  },
            ),
          );
        return call;
      },
      attempt.key,
    );
    settle();
    return CoreWorkspaceCoworkUpdateResultSchema.parse(sent.result);
  } catch (error) {
    const payload = payloadOf(error);
    // The key is held only while some send's outcome is unknown. A definite
    // refusal with a same-key retry (the daemon's Work Entry stamp) decided
    // nothing, and a same-key replay would have answered first.
    const outcomeUnknown =
      resendPrepareFailed ||
      (payload?.retry.kind === 'same_idempotency_key' &&
        !isDefiniteRefusal(payload));
    if (!outcomeUnknown) settle();
    const reason = payload ? refusalReason(payload) : undefined;
    const typed = reason === undefined ? undefined : COWORK_REFUSALS[reason];
    if (payload && typed) throw refused(typed, payload.message);
    throw error;
  }
}

function invalidPipelineResultsRequest(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message,
    details: { reason: 'invalid-request' },
    retry: { kind: 'never' },
  });
}

export interface WorktreePipelineResultsMarkSeenSendRequest {
  workspaceId: string;
  worktreeId: string;
  expectedCreatedAt: string;
  seen: readonly string[];
  unseen: readonly string[];
}

/** Daemon-only `core.worktree.pipelineResults.markSeen` (CAN-9912). */
export async function sendWorktreePipelineResultsMarkSeen(
  request: WorktreePipelineResultsMarkSeenSendRequest,
): Promise<CoreWorktreePipelineResultsMarkSeenResult> {
  const { workspaceId, worktreeId, expectedCreatedAt } = request;
  validateId(workspaceId, 'workspaceId');
  validateId(worktreeId, 'worktreeId');
  if (!isWritableScope(workspaceId))
    throw new WorktreeUpdateRefusedError(
      'read-only-scope',
      READ_ONLY_SCOPE_ERROR,
    );
  if (MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(workspaceId))
    throw invalidPipelineResultsRequest(
      `Project ${workspaceId} can't be changed this way.`,
    );
  const route = active;
  if (!route) throw daemonUnavailable('host_unavailable');
  const key = randomUUID();
  const params = CoreWorktreePipelineResultsMarkSeenParamsSchema.safeParse({
    workspaceId,
    worktreeId,
    expectedCreatedAt,
    seen: [...request.seen],
    unseen: [...request.unseen],
    _meta: { idempotencyKey: key },
  });
  if (!params.success)
    throw invalidPipelineResultsRequest(
      'Invalid sidebar pipeline results change',
    );
  try {
    const sent = await route.sendPipelineResultsMarkSeen(
      workspaceId,
      (client, options) =>
        client.instruction(MARK_SEEN_OP, params.data, options),
      key,
    );
    return CoreWorktreePipelineResultsMarkSeenResultSchema.parse(sent.result);
  } catch (error) {
    throw worktreeRefusal(error);
  }
}

/** Window or Remote Control bridge `projects:save` seen-marks update. */
export function routeWorktreePipelineResultsMarkSeen(
  request: WorktreePipelineResultsMarkSeenSendRequest,
  caller: CanopyCallerDescriptor | undefined,
): Promise<CoreWorktreePipelineResultsMarkSeenResult> {
  if (!isDaemonIpcSaveSender(caller))
    return Promise.reject(
      new CanopyOperationError({
        kind: 'permission_denied',
        message: "This project change can't be made from here.",
        retry: { kind: 'never' },
      }),
    );
  return sendWorktreePipelineResultsMarkSeen(request);
}

/** One root grant covers the selection. Only main projects it to local paths. */
export async function routeTemporaryRepositorySelection(
  name: string,
  proposedId: string,
  repos: { name: string; path: string }[],
): Promise<{ workspaceId: string; temporary: boolean; kind: string }> {
  const grantId = randomUUID();
  const key = randomUUID();
  const params = CoreWorkspaceCreateParamsSchema.parse({
    name,
    source: {
      kind: 'local_repository',
      workspaceKind: 'multi_repo',
      rootGrantId: grantId,
    },
    temporary: true,
    _meta: { idempotencyKey: key },
  });
  const sent = await active?.send(
    { operation: COWORK_CREATE, workspaceId: proposedId },
    (client) =>
      client.manifest.has('operations', PEER_ONLY_OPERATION)
        ? (session, options): Promise<unknown> =>
            session.instruction('core.workspace.create', params, {
              ...options,
              metadata: {
                ...options.metadata,
                temporaryRepositorySelection: { grantId, proposedId, repos },
              },
            })
        : null,
    key,
  );
  if (!sent)
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'Temporary project creation is unavailable on this host.',
      retry: { kind: 'never' },
    });
  const parsed = CoreWorkspaceCreateResultSchema.safeParse(sent.result);
  const workspace = parsed.data?.workspace;
  if (
    !workspace ||
    workspace.kind === 'cowork' ||
    (workspace.workspaceId === proposedId &&
      (!workspace.temporary || workspace.kind !== 'multi_repo'))
  )
    throw mayHaveCompleted(key);
  return workspace;
}
