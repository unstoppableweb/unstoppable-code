import { createHash, randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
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
import {
  DaemonWriteLeaseRefusal,
  missingWriteLease,
} from '../canopy-runtime/daemon-write-lease';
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

export const DAEMON_WORKTREE_SETTINGS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const RETENTION_OPERATION = 'core.workspace.retention.update';
const PLUGINS_OPERATION = 'core.workspace.plugins.update';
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

export const DAEMON_COWORK_SETTINGS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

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
  readonly platform?: PlatformOperatingSystem | null;
  readonly reachable?: () => boolean;
  readonly session: () => Promise<DaemonWorktreeSettingsClient>;
  readonly pluginsSession?: () => Promise<DaemonWorktreeSettingsClient>;
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
  readonly refused?: (error: unknown) => boolean;
  readonly readWorktreeRevision: (
    workspaceId: string,
    worktreeId: string,
  ) => Promise<W5RevisionEligibility | null>;
  readonly afterSave?: (
    save: DaemonWorktreeSettingsSave,
  ) => void | Promise<void>;
  readonly workEntriesMayHaveChanged?: (workspaceId: string) => void;
  readonly track?: (pending: Promise<unknown>) => void;
  readonly preForwardRefused?: (error: unknown) => boolean;
}

export interface DaemonWorktreeSettingsSave {
  readonly operation: DaemonWorktreeSettingsOperation;
  readonly workspaceId: string;
  readonly mayStampWorkEntries?: boolean;
  readonly mayChangePluginDefaults?: boolean;
}

export type DaemonWorktreeSettingsCall = Call;
type Call = (
  client: DaemonWorktreeSettingsClient,
  options: {
    readonly signal: AbortSignal;
    readonly metadata: { readonly idempotencyKey: string };
  },
) => Promise<unknown>;

export interface DaemonWorktreeSettingsRoute {
  send(
    save: DaemonWorktreeSettingsSave,
    prepare: (
      client: DaemonWorktreeSettingsClient,
    ) => Promise<Call | null> | Call | null,
    idempotencyKey?: string,
    fenced?: () => boolean,
  ): Promise<{ readonly result: unknown } | null>;
  sendStrict(
    save: DaemonWorktreeSettingsSave,
    prepare: (client: DaemonWorktreeSettingsClient) => Promise<Call> | Call,
    idempotencyKey: string,
  ): Promise<{ readonly result: unknown }>;
  sendRetention(
    workspaceId: string,
    call: Call,
    idempotencyKey?: string,
  ): Promise<{ readonly result: unknown }>;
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

function keyedOutage(error: CanopyOperationError): CanopyOperationError {
  return classifyError(error, 'external.background_service_unavailable');
}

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

export const WORKTREE_SETTINGS_DAEMON_UNAVAILABLE_CODE =
  'core.worktree.settings.daemonUnavailable';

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
  return busy
    ? classifyError(error, 'external.service_unavailable')
    : keyedOutage(error);
}

function pluginDefaultsUnserved(): CanopyOperationError {
  const error = new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      "Couldn't save default plugins with this background service. Update the app and try again.",
    retry: { kind: 'never' },
  });
  unservedPluginDefaults.add(error);
  return error;
}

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
  referenceId?: string,
): CanopyOperationError {
  const error = new CanopyOperationError({
    kind: 'unavailable',
    ...(referenceId && { referenceId }),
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

function writeLeaseRefusal(
  operation: DaemonWorktreeSettingsOperation,
  error: unknown,
  idempotencyKey?: string,
): CanopyOperationError | undefined {
  const lease = missingWriteLease(error);
  if (!lease) return undefined;
  if (
    operation === RETENTION_OPERATION ||
    operation === PLUGINS_OPERATION ||
    operation === 'core.workspace.cowork.update'
  ) {
    if (idempotencyKey !== undefined)
      return daemonUnavailable(
        'connection_lost',
        idempotencyKey,
        lease.referenceId,
      );
    return new DaemonWriteLeaseRefusal(
      lease,
      operation === RETENTION_OPERATION ? 'same_request' : 'after_refresh',
    );
  }
  if (
    operation.startsWith('core.workEntry.') ||
    operation.startsWith('core.worktree.')
  )
    return new DaemonWriteLeaseRefusal(
      lease,
      operation === 'core.workEntry.delete' ? 'after_refresh' : 'same_request',
    );
  return undefined;
}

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
  if (payload.code === 'core.workEntry.workspaceUnavailable') return true;
  return (
    DEFINITE_REFUSAL_KINDS.has(payload.kind) &&
    payload.retry.kind !== 'same_idempotency_key'
  );
}

function isRevisionConflict(payload: CanopyErrorPayload): boolean {
  return (
    payload.kind === 'conflict' &&
    typeof payload.code === 'string' &&
    payload.code.endsWith('.revisionConflict')
  );
}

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
  function createUnsent(error: unknown): CanopyOperationError | undefined {
    if (missingWriteLease(error)) return daemonUnavailable('connection_lost');
    const payload = payloadOf(error);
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
    idempotencyKey: string | undefined,
    onUncertain: (key: string) => CanopyOperationError,
    unsent?: (error: unknown) => CanopyOperationError | undefined,
    fenced?: () => boolean,
  ): Promise<{ readonly result: unknown }> {
    const key = idempotencyKey ?? randomUUID();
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
        const refused =
          unsent?.(error) ??
          writeLeaseRefusal(save.operation, error, idempotencyKey);
        if (refused) throw refused;
        const payload = payloadOf(error);
        if (payload !== null && isDefiniteRefusal(payload))
          throw new CanopyOperationError(payload);
        if (!fenced?.()) await afterSave?.(save);
        throw onUncertain(key);
      }
      if (!fenced?.()) await afterSave?.(save);
      return { result };
    } finally {
      if (save.mayStampWorkEntries === true)
        try {
          options.workEntriesMayHaveChanged?.(save.workspaceId);
        } catch {}
    }
  }
  return {
    readWorktreeRevision: options.readWorktreeRevision,
    track: options.track,
    send(save, prepare, idempotencyKey, fenced) {
      const plugins = save.operation === 'core.workspace.plugins.update';
      const pluginsSelected =
        platform !== null && DAEMON_PLUGIN_DEFAULTS_PLATFORMS[platform];
      const unavailable = (busy = false): CanopyOperationError =>
        pluginDefaultsUnavailable(busy, idempotencyKey);
      const pending = (async (): Promise<{
        readonly result: unknown;
      } | null> => {
        if (plugins && !pluginsSelected) throw pluginDefaultsUnserved();
        if (!plugins && !selected) throw daemonUnavailable('host_unavailable');
        const client = await openSession(
          plugins
            ? (options.pluginsSession ?? options.session)
            : options.session,
          (reason) => (plugins ? unavailable() : daemonUnavailable(reason)),
          plugins || save.operation.startsWith('core.sidebar.group.'),
          plugins
            ? (): CanopyOperationError => unavailable(true)
            : save.operation === COWORK_CREATE
              ? (): CanopyOperationError =>
                  daemonUnavailable('host_unavailable')
              : undefined,
          save.operation === COWORK_CREATE,
        );
        if (!client.manifest.has('operations', save.operation)) {
          if (plugins) throw pluginDefaultsUnserved();
          return null;
        }
        const call = await prepare(client);
        if (call === null) return null;
        return dispatch(
          save,
          client,
          call,
          idempotencyKey,
          (key) => {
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
      const pending = (async (): Promise<{ readonly result: unknown }> => {
        if (!selected) throw retentionUnserved();
        const client = await openSession(options.session, (reason) =>
          daemonUnavailable(reason, idempotencyKey),
        );
        if (
          !client.manifest.has('operations', RETENTION_OPERATION) ||
          !client.manifest.has('operations', PEER_ONLY_OPERATION)
        )
          throw retentionUnserved();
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
          idempotencyKey,
          (key) =>
            inProgress
              ? new CanopyOperationError(inProgress)
              : forwarded
                ? mayHaveCompleted(key, true)
                : lostAnswer(mayHaveCompleted(key)),
        );
      })();
      options.track?.(pending);
      return pending;
    },
    sendPipelineResultsMarkSeen(workspaceId, call, idempotencyKey) {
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
          idempotencyKey,
          (key) => lostAnswer(mayHaveCompleted(key)),
        );
      })();
      options.track?.(pending);
      return pending;
    },
  };
}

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

export interface DaemonPluginDefaultsLegacyAccountRefs {
  readonly startedAs: string | null;
  readonly account: (
    client: DaemonWorktreeSettingsClient,
  ) => Promise<string | null>;
  readonly canonicalize: () => Promise<{
    readonly change: unknown;
    readonly prepare: () => Promise<string>;
  }>;
}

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

function parseRawPluginDefaultsChange(
  change: unknown,
  legacy: DaemonPluginDefaultsLegacyAccountRefs | undefined,
): PluginDefaultsChange | null {
  const raw = PLUGIN_DEFAULTS_CHANGE_SCHEMA.safeParse(change);
  if (raw.success) return raw.data;
  if (!legacy) throw invalidPluginDefaults();
  return null;
}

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
  if (
    !isDaemonRoutableWindowCaller(caller) ||
    !isWritableScope(request.workspaceId) ||
    MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(request.workspaceId)
  )
    return null;
  const route = active;
  if (!route) throw pluginDefaultsUnavailable(false, request.idempotencyKey);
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
    if (sent === null) throw daemonSaveUnserved(PLUGINS_OPERATION);
    return CoreWorkspacePluginsUpdateResultSchema.parse(sent.result);
  };
}

type RegisteredRoute = ReturnType<typeof createDaemonWorktreeSettingsRoute>;
let active: RegisteredRoute | null = null;
const heldPluginKeys = new WeakSet<CanopyOperationError>();
const unservedPluginDefaults = new WeakSet<CanopyOperationError>();
interface PluginDefaultsAttempt {
  key: string;
  payload?: Promise<PluginDefaultsPayload>;
}
const pluginDefaultAttempts = new Map<string, PluginDefaultsAttempt>();
interface CoworkSettingsAttempt {
  key: string;
  settings?: Record<string, unknown>;
  baselineLeftToDaemon?: boolean;
  expectedCloudAccountId?: string;
}
const coworkSettingsAttempts = new Map<string, CoworkSettingsAttempt>();

interface CoworkCreateAttempt {
  readonly key: string;
  readonly creationToken: string;
  readonly createdAt: number;
}
const coworkCreateAttempts = new Map<string, CoworkCreateAttempt>();
const expiredCoworkCreateIdentities = new Set<string>();
const MAX_EXPIRED_COWORK_CREATE_IDENTITIES = 4_096;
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
let coworkCreatesClosed = false;

export function closeDaemonCoworkCreates(): void {
  coworkCreatesClosed = true;
}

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
      coworkCreatesClosed = true;
      pluginDefaultAttempts.clear();
      coworkSettingsAttempts.clear();
    }
  };
}

function routable(
  caller: CanopyCallerDescriptor | undefined,
  workspaceId: string,
  idempotencyKey: string | undefined,
): boolean {
  return (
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

function worktreeRefusal(error: unknown): unknown {
  const payload = payloadOf(error);
  const reason = payload ? refusalReason(payload) : undefined;
  if (payload && isWorktreeRefusal(reason))
    return new WorktreeUpdateRefusedError(reason, payload.message);
  return error;
}

export const DAEMON_WORKTREE_UPDATE_ATTEMPTS = 3;

function sendableRevision(
  eligibility: W5RevisionEligibility | null,
): number | null {
  if (eligibility === null) return null;
  if (eligibility.status === 'eligible') return eligibility.revision;
  return eligibility.reason === 'no-revision' ? 0 : null;
}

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
  if (!routable(caller, request.workspaceId, request.idempotencyKey))
    return false;
  const { workspaceId, worktreeId, expectedCreatedAt, worktreeOrder } = request;
  const grouping = request.patch.branchGroupingOverride !== undefined;
  if (grouping && isBotProjectId(workspaceId)) return false;
  const route = active;
  if (!route) throw daemonUnavailable('host_unavailable');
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
      _meta: { idempotencyKey: randomUUID() },
    });
  if (!build(request.expectedRevision ?? 0).success) return false;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const sent = await route.send(
        { operation: 'core.worktree.update', workspaceId },
        async (client) => {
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
  if (!routable(caller, request.workspaceId, request.idempotencyKey))
    return false;
  const route = active;
  if (!route) throw daemonUnavailable('host_unavailable');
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

export async function routeWorkEntryReorder(
  workspaceId: string,
  call: DaemonWorktreeSettingsCall,
  idempotencyKey: string,
): Promise<{ readonly result: unknown } | null> {
  if (!active) throw daemonOnlyRouteNotReady();
  return active.send(
    { operation: WORK_ENTRY_REORDER, workspaceId },
    () => call,
    idempotencyKey,
  );
}

export interface CoworkCreateAdmission {
  readonly signal: AbortSignal;
  readonly admittedRoute: RegisteredRoute | null;
}

export interface RouteCoworkCreateOptions {
  readonly submissionId?: string;
  readonly admission?: CoworkCreateAdmission;
}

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
  const deadlineSignal = options?.admission?.signal;
  if (deadlineSignal?.aborted === true)
    throw partlySaved(createShutdownTimeoutError());
  const admitted = options?.admission !== undefined;
  if (!admitted && coworkCreatesClosed) throw coworkCreatesClosedError();
  const route = options?.admission?.admittedRoute ?? active;
  if (!route) throw daemonUnavailable('host_unavailable');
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
  readonly expire: () => void;
}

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

const admittedCoworkCreates = new Set<AdmittedCoworkCreate>();

export const COWORK_CREATE_SHUTDOWN_DRAIN_MS = 10_000;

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
  if (trimmed.length === 0) return null;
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
      { operation: COWORK_CREATE, workspaceId: '' },
      (client) =>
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
    if (deadlineSignal?.aborted) throw partlySaved(error);
    const payload = payloadOf(error);
    if (payload?.code === 'core.workspace.outcomeExpired') {
      settle();
      throw partlySaved(error);
    }
    if (held !== undefined) throw partlySaved(error);
    if (
      payload !== null &&
      (isDefiniteRefusal(payload) ||
        (payload.kind === 'unavailable' &&
          payload.retry.kind === 'same_request'))
    ) {
      settle();
      throw error;
    }
    throw payload?.kind === 'unavailable' &&
      payload.retry.kind === 'after_refresh' &&
      isRecordWith(payload.details, attempt.key)
      ? partlySaved(error)
      : error;
  }
  if (deadlineSignal?.aborted) throw partlySaved(createShutdownTimeoutError());
  if (sent === null) {
    if (held !== undefined) throw partlySaved(createUnresolvedError());
    settle();
    if (coworkCreatesClosed) throw coworkCreatesClosedError();
    return null;
  }
  try {
    const { workspace } = CoreWorkspaceCreateResultSchema.parse(sent.result);
    if (workspace === null) throw new Error('The project was not created.');
    if (workspace.creationToken !== attempt.creationToken)
      throw new Error('The create answered with another creation token.');
    validateId(workspace.workspaceId, 'workspaceId');
    const created = await complete(
      workspace.workspaceId,
      attempt.creationToken,
      deadlineSignal,
    );
    if (deadlineSignal?.aborted) throw createShutdownTimeoutError();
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
    code: WORKTREE_SETTINGS_DAEMON_UNAVAILABLE_CODE,
    message: "Couldn't create the project while the app is closing.",
    details: { reason: 'shutting-down', effects: 'none' },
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
  idempotencyKey?: string;
}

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

const retentionAttempts = new Map<string, string>();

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
      if (active !== route) throw daemonOnlyRouteNotReady();
      const sent = await route.sendRetention(
        workspaceId,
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

export async function routeCoworkSettingsUpdate(
  request: {
    workspaceId: string;
    expectedRevision?: number;
    idempotencyKey?: string;
    settings: Record<string, unknown>;
    prepareSettings: (daemon: {
      readonly stampsWorkEntryBaseline: boolean;
      readonly resolvesAccountMcpRefsFor: string | null;
    }) => Promise<Record<string, unknown>>;
    readonly accountMcpRefsAccount?: (
      client: DaemonWorktreeSettingsClient,
    ) => Promise<string | null>;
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
