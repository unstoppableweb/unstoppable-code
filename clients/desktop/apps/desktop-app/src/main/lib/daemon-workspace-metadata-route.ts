import { createHash, randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CoreWorkspacePlanDetectionUpdateParamsSchema,
  CoreWorkspacePrivateMemoryUpdateParamsSchema,
  CoreWorkspacePrivateMemoryUpdateResultSchema,
  CORE_WORKSPACE_REORDER_ORDER_REVISION,
  CoreWorkspaceReorderParamsSchema,
  CoreWorkspaceReorderRequestSchema,
  CoreWorkspaceRepositoryAddParamsSchema,
  CoreWorkspaceRepositoryAddResultSchema,
  CoreWorkspaceRepositoryRemoveParamsSchema,
  CORE_WORKSPACE_UPDATE_ISSUE_TRACKER_REVISION,
  CORE_WORKSPACE_UPDATE_REQUIRE_KIND_REVISION,
  CoreWorkspaceUpdateParamsSchema,
  MUTATION_FENCE_RESERVED_WORKSPACE_IDS,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CoreWorkspaceReorderRequest,
  type CoreWorkspacePrivateMemoryUpdateResult,
  type CoreWorkspaceRepositoryAddResult,
} from '@canopy/protocol/canopy-core';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import { isDaemonRoutableWindowCaller } from '../canopy-runtime/daemon-routable-caller';
import {
  REMOTE_BRIDGE_CLIENT_INSTANCE_PREFIX,
  remoteBridgeOfCaller,
} from '../canopy-runtime/desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { KeyedAsyncLock } from './keyed-async-lock';
import { isWritableScope, READ_ONLY_SCOPE_ERROR } from './read-only-scope';

export const DAEMON_WORKSPACE_METADATA_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const DAEMON_WORKSPACE_REPOSITORY_ADD_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const DAEMON_WORKSPACE_METADATA_OPERATIONS = [
  'core.workspace.update',
  'core.workspace.reorder',
  'core.workspace.planDetection.update',
  'core.workspace.privateMemory.update',
  'core.workspace.repository.add',
  'core.workspace.repository.remove',
] as const;

const [
  OP_UPDATE,
  OP_REORDER,
  OP_PLAN_DETECTION,
  OP_PRIVATE_MEMORY,
  OP_REPOSITORY_ADD,
  OP_REPOSITORY_REMOVE,
] = DAEMON_WORKSPACE_METADATA_OPERATIONS;

const RETRY_NEVER = { kind: 'never' } as const;

export type DaemonWorkspaceMetadataOperation =
  (typeof DAEMON_WORKSPACE_METADATA_OPERATIONS)[number];

export interface DaemonWorkspaceMetadataClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<
    ElectronDaemonClient['manifest'],
    'has' | 'schemaRevisions'
  >;
}

export interface DaemonWorkspaceMetadataRouteOptions {
  readonly platform?: PlatformOperatingSystem | null;
  readonly reachable?: () => boolean;
  readonly session: () => Promise<DaemonWorkspaceMetadataClient>;
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
  readonly isRepositoryAddPeerProven?: (
    client: DaemonWorkspaceMetadataClient,
  ) => boolean;
  readonly track?: (pending: Promise<unknown>) => void;
}

export type DaemonWorkspaceMetadataCall = (
  client: DaemonWorkspaceMetadataClient,
  options: {
    readonly signal: AbortSignal;
    readonly metadata: { readonly idempotencyKey: string };
  },
) => Promise<unknown>;

export interface DaemonWorkspaceMetadataRoute {
  send(
    operation: DaemonWorkspaceMetadataOperation,
    call: DaemonWorkspaceMetadataCall,
    idempotencyKey?: string,
    failClosed?: boolean,
  ): Promise<{ readonly result: unknown } | null>;
  sendStrict(
    operation: DaemonWorkspaceMetadataStrictOperation,
    call: DaemonWorkspaceMetadataCall,
    options?: { readonly revision?: number },
  ): Promise<unknown>;
}

export type DaemonWorkspaceMetadataStrictOperation =
  | 'core.workspace.update'
  | 'core.workspace.reorder';

export function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function payloadOf(error: unknown): CanopyErrorPayload | null {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : null;
}

const maybeSaved = new WeakSet<object>();

export function mayHaveBeenSaved(error: unknown): boolean {
  return typeof error === 'object' && error !== null && maybeSaved.has(error);
}

export const WORKSPACE_METADATA_OUTCOME_UNKNOWN_CODE =
  'core.workspace.metadata.outcomeUnknown';

export const WORKSPACE_OUTCOME_EXPIRED_CODE = 'core.workspace.outcomeExpired';

const MAYBE_SAVED_MESSAGE =
  'This project change may have been saved. Check the project before trying again.';

function mayHaveCompleted(
  idempotencyKey: string,
  sameKey = false,
  code?: typeof WORKSPACE_METADATA_OUTCOME_UNKNOWN_CODE,
): CanopyOperationError {
  const error = new CanopyOperationError({
    kind: 'unavailable',
    ...(code !== undefined && { code }),
    message: MAYBE_SAVED_MESSAGE,
    details: { idempotencyKey },
    retry: sameKey
      ? { kind: 'same_idempotency_key' }
      : { kind: 'after_refresh', resource: 'workspaces' },
  });
  maybeSaved.add(error);
  return error;
}

export function partlySaved(cause: unknown): unknown {
  const payload = payloadOf(cause);
  if (payload?.code === WORKSPACE_METADATA_OUTCOME_UNKNOWN_CODE) return cause;
  if (
    payload?.code === WORKSPACE_OUTCOME_EXPIRED_CODE &&
    payload.kind === 'failed_precondition' &&
    payload.retry.kind === 'after_refresh'
  ) {
    if (typeof cause === 'object' && cause !== null) maybeSaved.add(cause);
    return cause;
  }
  const error = new CanopyOperationError(
    {
      kind: 'unavailable',
      code: WORKSPACE_METADATA_OUTCOME_UNKNOWN_CODE,
      message: MAYBE_SAVED_MESSAGE,
      retry: { kind: 'after_refresh', resource: 'workspaces' },
    },
    cause,
  );
  maybeSaved.add(error);
  return error;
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

export function isDefiniteRefusal(payload: CanopyErrorPayload): boolean {
  return (
    DEFINITE_REFUSAL_KINDS.has(payload.kind) &&
    payload.retry.kind !== 'same_idempotency_key'
  );
}

export function createDaemonWorkspaceMetadataRoute(
  options: DaemonWorkspaceMetadataRouteOptions,
): DaemonWorkspaceMetadataRoute {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const selected =
    platform !== null && DAEMON_WORKSPACE_METADATA_PLATFORMS[platform] === true;
  const repositoryAddSelected =
    platform !== null &&
    DAEMON_WORKSPACE_REPOSITORY_ADD_PLATFORMS[platform] === true;
  function run(
    operation: DaemonWorkspaceMetadataOperation,
    call: DaemonWorkspaceMetadataCall,
    strict: boolean,
    failClosed: boolean,
    key: string | undefined,
    sameKey: boolean,
    minRevision: number | undefined,
  ): Promise<{ readonly result: unknown } | null> {
    const isRepositoryAdd = operation === OP_REPOSITORY_ADD;
    const opSelected = isRepositoryAdd ? repositoryAddSelected : selected;
    if (!strict && !opSelected) return Promise.resolve(null);
    const pending = (async (): Promise<{
      readonly result: unknown;
    } | null> => {
      if (strict && !opSelected) throw daemonUnserved(operation);
      const client = await acquireDaemonSession(
        options,
        failClosed,
        strict ? key : undefined,
        strict ? WORKSPACE_METADATA_DAEMON_UNAVAILABLE_CODE : undefined,
      );
      if (!client) return null;
      if (
        !client.manifest.has('operations', operation) ||
        (minRevision !== undefined &&
          (client.manifest.schemaRevisions?.get(operation) ?? 1) <
            minRevision) ||
        (isRepositoryAdd &&
          options.isRepositoryAddPeerProven?.(client) === false)
      ) {
        if (strict) throw daemonUnserved(operation);
        return null;
      }
      const sendKey = key ?? randomUUID();
      try {
        return {
          result: await call(client, {
            signal: client.signal,
            metadata: { idempotencyKey: sendKey },
          }),
        };
      } catch (error) {
        const payload = payloadOf(error);
        if (
          !strict &&
          payload?.kind === 'not_found' &&
          payload.code === undefined &&
          payload.message === DAEMON_LEASE_REQUIRED_MESSAGE
        ) {
          if (!failClosed) throw mayHaveCompleted(sendKey, true);
          throw daemonUnavailable('lease_lapsed');
        }
        if (payload !== null && isDefiniteRefusal(payload))
          throw new CanopyOperationError(payload);
        if (strict && payload?.code === 'core.workspace.requestInProgress') {
          const inProgress = new CanopyOperationError(payload);
          maybeSaved.add(inProgress);
          throw inProgress;
        }
        throw mayHaveCompleted(
          sendKey,
          sameKey,
          strict ? WORKSPACE_METADATA_OUTCOME_UNKNOWN_CODE : undefined,
        );
      }
    })();
    options.track?.(pending);
    return pending;
  }
  return {
    send(operation, call, idempotencyKey, failClosed = true) {
      return run(
        operation,
        call,
        false,
        failClosed,
        idempotencyKey,
        operation === OP_REPOSITORY_ADD,
        undefined,
      );
    },
    sendStrict(operation, call, strict = {}) {
      return run(
        operation,
        call,
        true,
        true,
        randomUUID(),
        false,
        strict.revision,
      ).then((sent) => sent?.result);
    },
  };
}

export async function acquireDaemonSession<C>(
  options: {
    readonly reachable?: () => boolean;
    readonly session: () => Promise<C>;
    readonly unreachableReason: (
      error: unknown,
    ) => BackgroundServiceUnreachableReason | null;
    readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
  },
  failClosed: boolean,
  idempotencyKey?: string,
  code?: typeof WORKSPACE_METADATA_DAEMON_UNAVAILABLE_CODE,
): Promise<C | null> {
  if (options.reachable?.() === false) {
    if (!failClosed) return null;
    throw daemonUnavailable('latched', idempotencyKey, code);
  }
  try {
    return await options.session();
  } catch (error) {
    const reason = options.unreachableReason(error);
    if (reason === null) throw error;
    options.onFallback?.(reason);
    if (failClosed) throw daemonUnavailable(reason, idempotencyKey, code);
    return null;
  }
}

export const WORKSPACE_METADATA_DAEMON_UNAVAILABLE_CODE =
  'core.workspace.metadata.daemonUnavailable';

function daemonUnavailable(
  reason: BackgroundServiceUnreachableReason | 'latched' | 'lease_lapsed',
  idempotencyKey?: string,
  code?: typeof WORKSPACE_METADATA_DAEMON_UNAVAILABLE_CODE,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    ...(code !== undefined && { code }),
    message:
      "Couldn't save this project change because the background service is unavailable. Try again.",
    details: {
      ...(idempotencyKey !== undefined && { idempotencyKey }),
      reason,
      ...(code !== undefined && { effects: 'none' }),
    },
    retry: {
      kind:
        idempotencyKey === undefined ? 'same_request' : 'same_idempotency_key',
    },
  });
}

export const WORKSPACE_METADATA_DAEMON_UNSERVED_CODE =
  'core.workspace.metadata.daemonUnserved';

function daemonUnserved(
  operation: DaemonWorkspaceMetadataOperation | 'core.workspace.plugins.update',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: WORKSPACE_METADATA_DAEMON_UNSERVED_CODE,
    message:
      "Couldn't save this project change with this background service. Restart the app and try again.",
    details: { operation, effects: 'none' },
    retry: RETRY_NEVER,
  });
}

export function daemonSaveUnserved(
  operation: 'core.workspace.plugins.update',
): CanopyOperationError {
  return daemonUnserved(operation);
}

let active: DaemonWorkspaceMetadataRoute | null = null;
const REPOSITORY_ADD_ATTEMPT_TTL_MS = 5 * 60_000;
const REPOSITORY_ADD_ATTEMPT_LIMIT = 128;

interface RepositoryAddAttempt {
  readonly key: string;
  readonly selectionId: string;
  readonly workspaceId: string;
  createdAt: number;
  inFlight: boolean;
  sent: boolean;
}

const repositoryAddAttempts = new Map<string, RepositoryAddAttempt>();

const repositoryChanges = new KeyedAsyncLock();

export function withWorkspaceRepositoryChange<T>(
  request: {
    workspaceId: string;
    organizationSynced: boolean;
    idempotencyKey?: string;
  },
  caller: CanopyCallerDescriptor | undefined,
  change: () => Promise<T>,
): Promise<T> {
  const { workspaceId, idempotencyKey } = request;
  const route = routable(caller, [workspaceId], idempotencyKey, request);
  if (!route) return change();
  return repositoryChanges.run(workspaceId, () => {
    if (active !== route) throw daemonUnavailable('host_unavailable');
    return change();
  });
}

function pruneRepositoryAddAttempts(removedFrom?: string): string | undefined {
  const now = Date.now();
  let oldest: string | undefined;
  for (const [identity, entry] of repositoryAddAttempts) {
    if (entry.inFlight) continue;
    if (
      removedFrom === undefined
        ? now - entry.createdAt >= REPOSITORY_ADD_ATTEMPT_TTL_MS
        : entry.workspaceId === removedFrom
    )
      repositoryAddAttempts.delete(identity);
    else oldest ??= identity;
  }
  return oldest;
}

export function registerDaemonWorkspaceMetadataRoute(
  route: DaemonWorkspaceMetadataRoute,
): () => void {
  repositoryAddAttempts.clear();
  active = route;
  return (): void => {
    if (active === route) {
      active = null;
      repositoryAddAttempts.clear();
    }
  };
}

function routable(
  caller: CanopyCallerDescriptor | undefined,
  workspaceIds: readonly string[],
  idempotencyKey: string | undefined,
  options: { readonly organizationSynced?: boolean } = {},
): DaemonWorkspaceMetadataRoute | null {
  return active !== null &&
    options.organizationSynced !== true &&
    idempotencyKey === undefined &&
    isDaemonRoutableWindowCaller(caller) &&
    workspaceIds.every(
      (workspaceId) =>
        isWritableScope(workspaceId) &&
        !MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(workspaceId),
    )
    ? active
    : null;
}

function revision(expectedRevision: number | undefined): {
  expectedRevision?: number;
} {
  return expectedRevision === undefined ? {} : { expectedRevision };
}

function sha256Json(value: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function isDaemonIpcSaveSender(
  caller: CanopyCallerDescriptor | undefined,
): caller is CanopyCallerDescriptor {
  return isRemoteBridgeCaller(caller) || isDaemonRoutableWindowCaller(caller);
}

function isRemoteBridgeCaller(
  caller: CanopyCallerDescriptor | undefined,
): caller is CanopyCallerDescriptor {
  return (
    caller !== undefined &&
    caller.interfaceKind === 'desktop' &&
    caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID &&
    caller.clientInstanceId.startsWith(REMOTE_BRIDGE_CLIENT_INSTANCE_PREFIX) &&
    typeof remoteBridgeOfCaller(caller)?.bridgeId === 'number'
  );
}

function admitStrict(
  workspaceIds: readonly string[],
): DaemonWorkspaceMetadataRoute {
  for (const workspaceId of workspaceIds) {
    if (!isWritableScope(workspaceId))
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message: READ_ONLY_SCOPE_ERROR,
        details: { reason: 'read-only-scope' },
        retry: RETRY_NEVER,
      });
    if (MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(workspaceId))
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: `Project ${workspaceId} can't be changed this way.`,
        details: { reason: 'invalid-request' },
        retry: RETRY_NEVER,
      });
  }
  if (active === null)
    throw new CanopyOperationError({
      kind: 'unavailable',
      message:
        "Couldn't save this project change because the background service isn't ready. Try again.",
      retry: { kind: 'after_refresh', resource: 'workspaces' },
    });
  return active;
}

export function refuseSender(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message: "This project change can't be made from here.",
    retry: RETRY_NEVER,
  });
}

export function forwardedIdempotencyKey(
  caller: Pick<CanopyCallerDescriptor, 'principalId'>,
  idempotencyKey: string,
): string {
  return sha256Json([
    'core.workspace.metadata',
    caller.principalId,
    idempotencyKey,
  ]);
}

function isWireWorkspaceId(workspaceId: string): boolean {
  return CoreWorkspaceReorderParamsSchema.shape.activeWorkspaceId.safeParse(
    workspaceId,
  ).success;
}

function unsendable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message: "This project change isn't valid. Check it and try again.",
    details: { reason: 'invalid-patch' },
    retry: RETRY_NEVER,
  });
}

async function sendWorkspaceReorder(
  request: CoreWorkspaceReorderRequest,
): Promise<void> {
  const wire: CoreWorkspaceReorderRequest =
    'workspaceOrder' in request
      ? {
          ...request,
          workspaceOrder: request.workspaceOrder.filter(isWireWorkspaceId),
        }
      : {
          ...request,
          visibleWorkspaceIds:
            request.visibleWorkspaceIds.filter(isWireWorkspaceId),
        };
  const whole = 'workspaceOrder' in wire;
  if (whole && wire.workspaceOrder.length === 0) return;
  const route = admitStrict(
    whole
      ? wire.workspaceOrder
      : [wire.activeWorkspaceId, wire.overWorkspaceId],
  );
  const params = CoreWorkspaceReorderRequestSchema.safeParse(wire);
  if (!params.success) throw unsendable();
  await route.sendStrict(
    OP_REORDER,
    (client, options) =>
      client.instruction('core.workspace.reorder', params.data, options),
    whole ? { revision: CORE_WORKSPACE_REORDER_ORDER_REVISION } : {},
  );
}

export function admitWorkspaceUpdate(
  request: {
    workspaceId: string;
    patch: Record<string, unknown>;
    expectedRevision?: number;
    requireKind?: 'cowork';
  },
  caller: CanopyCallerDescriptor | undefined,
): () => Promise<unknown> {
  if (!isDaemonIpcSaveSender(caller)) throw refuseSender();
  admitStrict([request.workspaceId]);
  const params = CoreWorkspaceUpdateParamsSchema.safeParse({
    workspaceId: request.workspaceId,
    ...revision(request.expectedRevision),
    ...(request.requireKind !== undefined && {
      requireKind: request.requireKind,
    }),
    patch: request.patch,
    _meta: { idempotencyKey: randomUUID() },
  });
  if (!params.success) throw unsendable();
  return () =>
    admitStrict([request.workspaceId]).sendStrict(
      OP_UPDATE,
      (client, options) =>
        client.instruction('core.workspace.update', params.data, options),
      params.data.patch.issueTracker !== undefined
        ? { revision: CORE_WORKSPACE_UPDATE_ISSUE_TRACKER_REVISION }
        : request.requireKind !== undefined
          ? { revision: CORE_WORKSPACE_UPDATE_REQUIRE_KIND_REVISION }
          : {},
    );
}

export async function routeWorkspaceUpdate(
  request: {
    workspaceId: string;
    patch: Record<string, unknown>;
    expectedRevision?: number;
  },
  caller: CanopyCallerDescriptor | undefined,
): Promise<unknown> {
  return admitWorkspaceUpdate(request, caller)();
}

export function routeWorkspaceReorder(
  request: CoreWorkspaceReorderRequest,
  caller: CanopyCallerDescriptor | undefined,
): Promise<void> {
  if (!isDaemonIpcSaveSender(caller)) return Promise.reject(refuseSender());
  return sendWorkspaceReorder(request);
}

export async function routeWorkspacePlanDetectionUpdate(
  request: {
    workspaceId: string;
    planDetection: unknown;
    expectedRevision?: number;
    idempotencyKey?: string;
  },
  caller: CanopyCallerDescriptor | undefined,
): Promise<boolean> {
  const route = routable(caller, [request.workspaceId], request.idempotencyKey);
  if (!route) return false;
  const params = CoreWorkspacePlanDetectionUpdateParamsSchema.safeParse({
    workspaceId: request.workspaceId,
    ...revision(request.expectedRevision),
    planDetection: request.planDetection,
  });
  if (!params.success) return false;
  const sent = await route.send(OP_PLAN_DETECTION, (client, options) =>
    client.instruction(
      'core.workspace.planDetection.update',
      params.data,
      options,
    ),
  );
  return sent !== null;
}

export async function routeWorkspacePrivateMemoryUpdate(
  request: {
    workspaceId: string;
    privateMemory: boolean;
    expectedRevision?: number;
    idempotencyKey?: string;
  },
  caller: CanopyCallerDescriptor | undefined,
): Promise<CoreWorkspacePrivateMemoryUpdateResult | null> {
  const route = routable(caller, [request.workspaceId], request.idempotencyKey);
  if (!route) return null;
  const params = CoreWorkspacePrivateMemoryUpdateParamsSchema.safeParse({
    workspaceId: request.workspaceId,
    ...revision(request.expectedRevision),
    privateMemory: request.privateMemory,
  });
  if (!params.success) return null;
  const sent = await route.send(OP_PRIVATE_MEMORY, async (client, options) =>
    CoreWorkspacePrivateMemoryUpdateResultSchema.parse(
      await client.instruction(
        'core.workspace.privateMemory.update',
        params.data,
        options,
      ),
    ),
  );
  return sent === null
    ? null
    : CoreWorkspacePrivateMemoryUpdateResultSchema.parse(sent.result);
}

export function workspaceRepositoryAddParams(
  request: {
    workspaceId: string;
    expectedRevision?: number;
    repository: { id?: string; name?: string };
  },
  selectionId: string,
): ReturnType<typeof CoreWorkspaceRepositoryAddParamsSchema.safeParse> {
  const { id, name } = request.repository;
  return CoreWorkspaceRepositoryAddParamsSchema.safeParse({
    workspaceId: request.workspaceId,
    ...revision(request.expectedRevision),
    repository: {
      selection: {
        kind: 'local_picker_selection',
        selectionId,
      },
      ...(id !== undefined && { id }),
      ...(name !== undefined && { name }),
    },
  });
}

export async function routeWorkspaceRepositoryAdd(
  request: {
    workspaceId: string;
    repository: {
      repoPath: string;
      id?: string;
      name?: string;
      source?: string;
      manifestUrl?: string;
    };
    organizationSynced: boolean;
    expectedRevision?: number;
    idempotencyKey?: string;
  },
  caller: CanopyCallerDescriptor | undefined,
): Promise<CoreWorkspaceRepositoryAddResult | null> {
  const route =
    request.repository.source === undefined &&
    request.repository.manifestUrl === undefined
      ? routable(caller, [request.workspaceId], request.idempotencyKey, request)
      : null;
  if (!route) return null;
  const { id, name, repoPath } = request.repository;
  if (repoPath.length < 1 || repoPath.length > 4096) return null;
  const oldest = pruneRepositoryAddAttempts();
  const identity = sha256Json([
    caller?.principalId,
    caller?.clientInstanceId,
    request.workspaceId,
    request.expectedRevision,
    repoPath,
    id,
    name,
  ]);
  const held = repositoryAddAttempts.get(identity);
  if (held?.inFlight) throw mayHaveCompleted(held.key, true);
  const attempt: RepositoryAddAttempt = held ?? {
    key: randomUUID(),
    selectionId: randomUUID(),
    workspaceId: request.workspaceId,
    createdAt: Date.now(),
    inFlight: false,
    sent: false,
  };
  const params = workspaceRepositoryAddParams(request, attempt.selectionId);
  if (!params.success) return null;
  if (!held && repositoryAddAttempts.size >= REPOSITORY_ADD_ATTEMPT_LIMIT) {
    if (oldest === undefined)
      throw new CanopyOperationError({
        kind: 'resource_exhausted',
        message:
          "Couldn't add this repository while earlier project changes are unresolved. Check those projects and try again.",
        retry: { kind: 'after_refresh', resource: 'workspaces' },
      });
    repositoryAddAttempts.delete(oldest);
  }
  attempt.inFlight = true;
  repositoryAddAttempts.set(identity, attempt);
  let keep = false;
  let parsed: CoreWorkspaceRepositoryAddResult | undefined;
  try {
    const sent = await route.send(
      OP_REPOSITORY_ADD,
      async (client, options) => {
        attempt.sent = true;
        parsed = CoreWorkspaceRepositoryAddResultSchema.parse(
          await client.instruction(
            'core.workspace.repository.add',
            params.data,
            {
              ...options,
              metadata: {
                ...options.metadata,
                repositorySelectionPath: repoPath,
              },
            },
          ),
        );
        return parsed;
      },
      attempt.key,
      !attempt.sent,
    );
    if (sent === null) {
      if (attempt.sent) throw mayHaveCompleted(attempt.key, true);
      return null;
    }
    return parsed ?? CoreWorkspaceRepositoryAddResultSchema.parse(sent.result);
  } catch (error) {
    keep =
      attempt.sent &&
      (mayHaveBeenSaved(error) ||
        payloadOf(error)?.retry.kind === 'same_idempotency_key');
    throw error;
  } finally {
    attempt.inFlight = false;
    if (keep) attempt.createdAt = Date.now();
    else if (repositoryAddAttempts.get(identity) === attempt)
      repositoryAddAttempts.delete(identity);
  }
}

export function workspaceRepositoryRemoveParams(request: {
  workspaceId: string;
  repoId: string;
  expectedRevision?: number;
}): ReturnType<typeof CoreWorkspaceRepositoryRemoveParamsSchema.safeParse> {
  return CoreWorkspaceRepositoryRemoveParamsSchema.safeParse({
    workspaceId: request.workspaceId,
    repoId: request.repoId,
    ...revision(request.expectedRevision),
  });
}

export async function routeWorkspaceRepositoryRemove(
  request: {
    workspaceId: string;
    repoId: string;
    organizationSynced: boolean;
    expectedRevision?: number;
    idempotencyKey?: string;
  },
  caller: CanopyCallerDescriptor | undefined,
): Promise<boolean> {
  const { workspaceId } = request;
  const route = routable(
    caller,
    [workspaceId],
    request.idempotencyKey,
    request,
  );
  const params = route && workspaceRepositoryRemoveParams(request);
  let sent = null;
  if (route && params?.success) {
    try {
      sent = await route.send(OP_REPOSITORY_REMOVE, (client, options) =>
        client.instruction(
          'core.workspace.repository.remove',
          params.data,
          options,
        ),
      );
    } catch (error) {
      if (mayHaveBeenSaved(error)) pruneRepositoryAddAttempts(workspaceId);
      throw error;
    }
  }
  pruneRepositoryAddAttempts(workspaceId);
  return sent !== null;
}
