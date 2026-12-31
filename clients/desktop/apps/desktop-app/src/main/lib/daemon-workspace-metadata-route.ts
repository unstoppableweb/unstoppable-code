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
  CORE_WORKSPACE_UPDATE_REQUIRE_KIND_REVISION,
  CoreWorkspaceUpdateParamsSchema,
  CoreWorkspaceUpdateResultSchema,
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

/**
 * The W5 workspace metadata saves Electron main sends to the daemon
 * (CAN-9912). Since CAN-5761 the daemon is the only process that applies
 * `workspace_index`, `workspace_manifest` and `worktree_list`; this moves
 * the decision too. The daemon's hosted metadata module (W7a-3) serves
 * them: general metadata saves use `core.workspace.write` on every same-user
 * connection, while `core.workspace.repository.add` also requires the
 * launching desktop's proven-peer marker (`core.workspace.repository.write`)
 * and checks peer proof before send so an attached-not-spawned desktop stays
 * in process cleanly.
 *
 * `core.workspace.update` and `core.workspace.reorder` are daemon-only
 * (CAN-9912 C1, `sendStrict`): a window's or Remote Control bridge's save and
 * a forwarded wire call are sent, and nothing ever runs in process for them.
 * For plan detection, private memory and repository membership, only this
 * computer's own windows use main's session. Fresh saves refuse an outage
 * before dispatch as `unavailable` with `same_request`. A repository add
 * with a previously uncertain send keeps its key and selection instead.
 * Organization sync, Remote Control, non-window callers, unselected hosts
 * and daemons that do not offer the operation keep their in-process path.
 */

/** Which hosts send these saves to the daemon. macOS, Linux and Windows. */
export const DAEMON_WORKSPACE_METADATA_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/**
 * Which hosts send `core.workspace.repository.add` to the daemon (CAN-9912).
 * Uses the owner credential's desktop peer proof on macOS, Linux and Windows.
 */
export const DAEMON_WORKSPACE_REPOSITORY_ADD_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** The operations this route sends, each to the daemon's hosted module. */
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
  /** Test-only; production reads the host's platform. */
  readonly platform?: PlatformOperatingSystem | null;
  /** False while the daemon is latched unreachable: no attach is tried. */
  readonly reachable?: () => boolean;
  /** Main's own session; throws an unreachable daemon as such. */
  readonly session: () => Promise<DaemonWorkspaceMetadataClient>;
  /** Why an error means no daemon was reached, or null. */
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
  /**
   * Whether the attached daemon session proved it is the launching desktop's
   * peer (required for `core.workspace.repository.add`). Defaults to true when
   * omitted in unit tests.
   */
  readonly isRepositoryAddPeerProven?: (
    client: DaemonWorkspaceMetadataClient,
  ) => boolean;
  /** Called with each routed save's settlement, so shutdown can wait for it. */
  readonly track?: (pending: Promise<unknown>) => void;
}

/** One typed send of an operation on a session, with its call options. */
export type DaemonWorkspaceMetadataCall = (
  client: DaemonWorkspaceMetadataClient,
  options: {
    readonly signal: AbortSignal;
    readonly metadata: { readonly idempotencyKey: string };
  },
) => Promise<unknown>;

/** A sent save's answer, or `null` when the save stays in process. */
export interface DaemonWorkspaceMetadataRoute {
  send(
    operation: DaemonWorkspaceMetadataOperation,
    call: DaemonWorkspaceMetadataCall,
    idempotencyKey?: string,
    /** False only for a repository add whose earlier send may have committed. */
    failClosed?: boolean,
  ): Promise<{ readonly result: unknown } | null>;
  /**
   * The daemon-only send of `core.workspace.update` and
   * `core.workspace.reorder` (CAN-9912 C1): never kept in process. A host
   * that isn't selected, an unreachable daemon or one that doesn't offer the
   * operation (or `revision`) refuses with nothing sent; a lost answer is
   * refused as "may have been saved". `idempotencyKey` is the caller's own,
   * kept for a same-key retry; without one each save mints a fresh key.
   */
  sendStrict(
    operation: DaemonWorkspaceMetadataStrictOperation,
    call: DaemonWorkspaceMetadataCall,
    options?: {
      readonly idempotencyKey?: string;
      readonly revision?: number;
    },
  ): Promise<unknown>;
}

/** The operations main never decides in process (CAN-9912 C1). */
export type DaemonWorkspaceMetadataStrictOperation =
  | 'core.workspace.update'
  | 'core.workspace.reorder';

/** The host's platform, or null where it can't be read. */
export function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** A typed daemon or runtime error's payload, else null. */
export function payloadOf(error: unknown): CanopyErrorPayload | null {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : null;
}

/**
 * The answer to a save the daemon may have applied. No IPC caller can resend
 * the route's own key, so the hint is to refresh before deciding again: a
 * relative move made twice would move twice.
 */
const maybeSaved = new WeakSet<object>();

/** True for the route's own "may have been saved" refusal. */
export function mayHaveBeenSaved(error: unknown): boolean {
  return typeof error === 'object' && error !== null && maybeSaved.has(error);
}

/**
 * Main's own "may have been saved" for a window's or bridge's save
 * (CAN-10226). It never crosses the wire, so the operations' declared codes
 * don't list it. The IPC boundary presents it as
 * `external.project_change_maybe_saved`, the refresh-first copy.
 */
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

/**
 * A save of several parts that failed after an earlier part committed: the
 * project may have changed, so the caller refreshes before deciding again.
 */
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

/**
 * The kinds the daemon's metadata commands refuse with before deciding. The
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

/** A refusal that decided nothing: a refusal kind not asking for a same-key retry. */
export function isDefiniteRefusal(payload: CanopyErrorPayload): boolean {
  return (
    DEFINITE_REFUSAL_KINDS.has(payload.kind) &&
    payload.retry.kind !== 'same_idempotency_key'
  );
}

/** Constructing the route makes no daemon contact. */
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
    // Tracked from here, before the session attach, so shutdown's drain
    // also waits for a save still opening its session.
    const pending = (async (): Promise<{
      readonly result: unknown;
    } | null> => {
      // A forwarded wire call's refusal keeps the wire's own payload.
      const coded = strict && !sameKey;
      if (strict && !opSelected) throw daemonUnserved(operation, coded);
      const client = await acquireDaemonSession(
        options,
        failClosed,
        strict ? key : undefined,
        coded ? WORKSPACE_METADATA_DAEMON_UNAVAILABLE_CODE : undefined,
      );
      if (!client) return null;
      // A daemon without W5 events composes no metadata commands, and an
      // attached session without desktop peer proof cannot run peer-only
      // `core.workspace.repository.add` (for example a reopened Windows
      // desktop before CAN-6986 owner handover): stay in process before send.
      if (
        !client.manifest.has('operations', operation) ||
        (minRevision !== undefined &&
          (client.manifest.schemaRevisions?.get(operation) ?? 1) <
            minRevision) ||
        (isRepositoryAdd &&
          options.isRepositoryAddPeerProven?.(client) === false)
      ) {
        if (strict) throw daemonUnserved(operation, coded);
        return null;
      }
      // A fresh key per save (or the retained/forwarded key).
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
        // This refusal decides nothing about an earlier uncertain add.
        if (
          !strict &&
          payload?.kind === 'not_found' &&
          payload.code === undefined &&
          payload.message === DAEMON_LEASE_REQUIRED_MESSAGE
        ) {
          if (!failClosed) throw mayHaveCompleted(sendKey, true);
          throw daemonUnavailable('lease_lapsed');
        }
        // A typed refusal keeps its payload, so a revision conflict still
        // tells the renderer to refresh. Anything else after the send, a
        // malformed answer included, may have been applied.
        if (payload !== null && isDefiniteRefusal(payload))
          throw new CanopyOperationError(payload);
        // The same key's first attempt still holds its reservation: the
        // daemon's typed answer tells the caller to retry that key; the
        // outcome is unknown, so main refreshes as for a lost answer.
        if (strict && payload?.code === 'core.workspace.requestInProgress') {
          const inProgress = new CanopyOperationError(payload);
          maybeSaved.add(inProgress);
          throw inProgress;
        }
        throw mayHaveCompleted(
          sendKey,
          sameKey,
          coded ? WORKSPACE_METADATA_OUTCOME_UNKNOWN_CODE : undefined,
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
        strict.idempotencyKey ?? randomUUID(),
        strict.idempotencyKey !== undefined,
        strict.revision,
      ).then((sent) => sent?.result);
    },
  };
}

/**
 * Main's own session for a send, shared by the W5 metadata and conversion
 * routes. A latch or unreachable session refuses a fresh save. For an
 * uncertain repository add, null lets the caller report the earlier send
 * with its retained key. Unclassified errors propagate unchanged.
 */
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

/**
 * Main's own pre-send refusal of a strict metadata save (`core.workspace.update`
 * or `.reorder`) while the daemon is latched or unreachable (CAN-10226). It
 * never crosses the wire, so the operations' declared codes don't list it. The
 * IPC boundary presents it as `external.background_service_unavailable`.
 */
export const WORKSPACE_METADATA_DAEMON_UNAVAILABLE_CODE =
  'core.workspace.metadata.daemonUnavailable';

/** Nothing was sent: the daemon could not be reached. */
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

/**
 * Main's own pre-send refusal of a window's or bridge's strict metadata save
 * (`core.workspace.update` or `.reorder`) that the attached daemon doesn't
 * serve, or not at the revision the save needs, such as an older daemon that
 * survived an update (CAN-10226). It never crosses the wire. The IPC boundary
 * presents it as `external.background_service_unavailable`, whose repair step
 * is restarting the app, never as a defect.
 */
export const WORKSPACE_METADATA_DAEMON_UNSERVED_CODE =
  'core.workspace.metadata.daemonUnserved';

/** Nothing was sent: this daemon (or host) does not serve the save. */
function daemonUnserved(
  operation: DaemonWorkspaceMetadataOperation | 'core.workspace.plugins.update',
  coded = false,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    ...(coded && { code: WORKSPACE_METADATA_DAEMON_UNSERVED_CODE }),
    // A coded refusal's details copy matches its catalog Restart step: after
    // an update the app is current and the attached daemon is the old part.
    message: coded
      ? "Couldn't save this project change with this background service. Restart the app and try again."
      : "Couldn't save this project change with this background service. Update the app and try again.",
    details: { operation, ...(coded && { effects: 'none' }) },
    retry: RETRY_NEVER,
  });
}

/**
 * The same coded refusal for a Cowork save's explicit default plugins
 * (CAN-10263), so every part of `chat-project:update` presents one outage.
 */
export function daemonSaveUnserved(
  operation: 'core.workspace.plugins.update',
): CanopyOperationError {
  return daemonUnserved(operation, true);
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

/** Uncertain repository adds keep their key and selection across immediate retries. */
const repositoryAddAttempts = new Map<string, RepositoryAddAttempt>();

const repositoryChanges = new KeyedAsyncLock();

/**
 * Window commands share retry state across dispatchers. Keep the receipt
 * lookup, send, invalidation and add notification in the same workspace turn.
 * Never redirect a queued save to a replacement route or a local writer.
 */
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

/**
 * A removal invalidates the workspace's old receipts. Before an add, expire
 * settled attempts and find the oldest eviction candidate for a new identity.
 */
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

/** Composition owns the route; an older registration cannot clear a newer one. */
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

/**
 * Whether a save may take the route: the local window's own, for a
 * writable workspace the daemon's fence does not reserve. Everything else,
 * including a keyed retry, keeps its in-process call and its own refusals.
 * So does a repository change the org sync keeps on the organization
 * (`organizationSynced`, the sync's own decision from the read it pushes
 * by): the daemon refuses an organization's multi-repo project, and the
 * sync must push the change (CAN-9912).
 */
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

/**
 * The callers whose `core.workspace.update`, `core.workspace.reorder` (CAN-9912
 * C1), `core.workspace.retention.update` (CAN-4414) and Cowork explicit
 * default plugins (`chat-project:update`, CAN-10263) IPC saves main sends:
 * its own windows and, under Ruling 19:32 (R1), a Remote Control bridge main
 * already admitted for the channel. Both reach the daemon on main's own
 * session with `core.workspace.write`, which every same-user connection
 * holds; neither gains a save it lacked.
 */
export function isDaemonIpcSaveSender(
  caller: CanopyCallerDescriptor | undefined,
): caller is CanopyCallerDescriptor {
  return isRemoteBridgeCaller(caller) || isDaemonRoutableWindowCaller(caller);
}

/** A paired controller's caller on its bridge, as main derives it. */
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

/**
 * Main's own checks before a strict send: the route is registered, and each
 * workspace is writable and not one the daemon's fence reserves. A refusal
 * here sends nothing.
 */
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

/** A caller that is neither this computer's window nor a Remote Control bridge. */
export function refuseSender(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message: "This project change can't be made from here.",
    retry: RETRY_NEVER,
  });
}

/**
 * A wire caller's key, scoped to its principal: main sends every forwarded
 * call on its own session, where the daemon's receipts would otherwise share
 * one principal (A13), so two callers' equal keys never replay each other.
 */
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

/**
 * `core.workspace.update`, decided only by the daemon (CAN-9912 C1).
 * `idempotencyKey` is a wire caller's forwarded key; an IPC save mints its
 * own. A wire caller reads the result, the workspace as the decision left
 * it, so `readResult` parses it inside the send: a malformed answer is
 * refused as "may have been saved". An IPC save never reads it.
 */
export async function sendWorkspaceUpdate(
  request: WorkspaceUpdateRequest,
): Promise<unknown> {
  return admitWorkspaceUpdateSend(request)();
}

interface WorkspaceUpdateRequest {
  workspaceId: string;
  patch: Record<string, unknown>;
  expectedRevision?: number;
  requireKind?: 'cowork';
  idempotencyKey?: string;
  readResult?: boolean;
}

/**
 * Main's checks of a `core.workspace.update` and its wire params, with nothing
 * sent; the send this returns admits the route again when it runs.
 */
function admitWorkspaceUpdateSend(
  request: WorkspaceUpdateRequest,
): () => Promise<unknown> {
  admitStrict([request.workspaceId]);
  const params = CoreWorkspaceUpdateParamsSchema.safeParse({
    workspaceId: request.workspaceId,
    ...revision(request.expectedRevision),
    ...(request.requireKind !== undefined && {
      requireKind: request.requireKind,
    }),
    patch: request.patch,
    // The schema requires a key; the client replaces `_meta` with the
    // route's own call metadata, so this one only validates the shape.
    _meta: { idempotencyKey: randomUUID() },
  });
  if (!params.success) throw unsendable();
  return () =>
    admitStrict([request.workspaceId]).sendStrict(
      OP_UPDATE,
      async (client, options) => {
        const result = await client.instruction(
          'core.workspace.update',
          params.data,
          options,
        );
        return request.readResult === true
          ? CoreWorkspaceUpdateResultSchema.parse(result)
          : result;
      },
      {
        ...(request.idempotencyKey !== undefined && {
          idempotencyKey: request.idempotencyKey,
        }),
        // A daemon that predates `requireKind` is refused as unserved, never
        // sent the save without its kind check.
        ...(request.requireKind !== undefined && {
          revision: CORE_WORKSPACE_UPDATE_REQUIRE_KIND_REVISION,
        }),
      },
    );
}

/** An id the reorder wire can name (the desktop `validateId` charset). */
function isWireWorkspaceId(workspaceId: string): boolean {
  return CoreWorkspaceReorderParamsSchema.shape.activeWorkspaceId.safeParse(
    workspaceId,
  ).success;
}

/** A save the wire cannot carry: refused before anything is sent. */
function unsendable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message: "This project change isn't valid. Check it and try again.",
    details: { reason: 'invalid-patch' },
    retry: RETRY_NEVER,
  });
}

/**
 * `core.workspace.reorder`, decided only by the daemon (CAN-9912 C1): a
 * move, or the sidebar save's whole order (schema revision 2, sent only to a
 * daemon that advertises it).
 */
export async function sendWorkspaceReorder(
  request: CoreWorkspaceReorderRequest & { idempotencyKey?: string },
): Promise<void> {
  const { idempotencyKey, ...asked } = request;
  // A legacy id the wire can't name (CAN-7357) takes no slot and keeps its
  // place, as an unlisted workspace does; it never blocks the others' move.
  const wire: CoreWorkspaceReorderRequest =
    'workspaceOrder' in asked
      ? {
          ...asked,
          workspaceOrder: asked.workspaceOrder.filter(isWireWorkspaceId),
        }
      : {
          ...asked,
          visibleWorkspaceIds:
            asked.visibleWorkspaceIds.filter(isWireWorkspaceId),
        };
  const whole = 'workspaceOrder' in wire;
  // Nothing named that the wire can carry: nothing to move.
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
    {
      ...(idempotencyKey !== undefined && { idempotencyKey }),
      ...(whole && { revision: CORE_WORKSPACE_REORDER_ORDER_REVISION }),
    },
  );
}

/**
 * Admits a window's or Remote Control bridge's `core.workspace.update` IPC
 * save with nothing sent (the sender, the scope, the route and the wire
 * params) and returns its send, so a save of several parts can refuse before
 * any part writes (CAN-10226).
 */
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
  return admitWorkspaceUpdateSend(request);
}

/** A window's or Remote Control bridge's `core.workspace.update` IPC save. */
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

/** A window's or Remote Control bridge's `core.workspace.reorder` IPC save. */
export function routeWorkspaceReorder(
  request: CoreWorkspaceReorderRequest,
  caller: CanopyCallerDescriptor | undefined,
): Promise<void> {
  if (!isDaemonIpcSaveSender(caller)) return Promise.reject(refuseSender());
  return sendWorkspaceReorder(request);
}

/** `core.workspace.planDetection.update`: true when the daemon took it. */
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

/**
 * `core.workspace.privateMemory.update`: the daemon's decided choice, or
 * `null` when the save stays in process.
 */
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
  const sent = await route.send(
    OP_PRIVATE_MEMORY,
    // Parsed inside the send, so a malformed answer to a save the daemon
    // applied is refused as "may have been saved".
    async (client, options) =>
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

/** Both projections send the same path-free selection. Only a retry reuses it. */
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

/**
 * `core.workspace.repository.add`: the daemon's decided repository, or `null`
 * when the add stays in process. Organization-owned multi-repo projects stay
 * on main's org-sync path (`organizationSynced`, CAN-9912). Uncertain sends
 * keep their key and selection id so an identical retry replays the decision.
 */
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
      // Parsed inside the send, so a malformed answer after a daemon decision
      // is refused as "may have been saved" with same_idempotency_key.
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
      // Once an earlier attempt reached the wire, a retry that finds the
      // daemon restarting or unreachable must never fall back in process or
      // discard the retained idempotency key.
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

/**
 * `core.workspace.repository.remove`: true when the daemon took it. An
 * organization's multi-repo project, as the org sync decided it
 * (`organizationSynced`), keeps its removal in process (CAN-9912).
 */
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
      // Only a removal that may have committed can invalidate a prior add.
      if (mayHaveBeenSaved(error)) pruneRepositoryAddAttempts(workspaceId);
      throw error;
    }
  }
  // The daemon answered or the caller will proceed with a local removal.
  pruneRepositoryAddAttempts(workspaceId);
  return sent !== null;
}
