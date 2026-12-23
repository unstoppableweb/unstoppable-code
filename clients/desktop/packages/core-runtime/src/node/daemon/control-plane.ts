import { DEFAULT_MAX_ACTIVE_REQUESTS } from './limits';
import { Buffer } from 'node:buffer';
import { Duplex } from 'node:stream';
import {
  CANOPY_MAX_MESSAGE_BYTES,
  CanopyTransportError,
  createCanopyFramedConnection,
  resolveCanopyChannelLimits,
  type CanopyFramedAuthOptions,
  type CanopyFramedConnectionOptions,
} from '@canopy/core-transport';
import type { CanopyFramedConnection } from '@canopy/core-transport/types';
import type { CanopyConnectionPeer } from '@canopy/core-transport/types';
import { createErrorReferenceId } from '@canopy/protocol/app-errors';
import {
  CANOPY_HOST_EXECUTION_MEMBER,
  CANOPY_JSON_RPC_PROTOCOL_ERROR_CODES,
  CANOPY_NOT_ADMITTED_CODE,
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CORE_ERROR_REFERENCE_CAPABILITY,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_ENTRY_IMPORT_CANCEL,
  CORE_CHAT_TRANSCRIPT_SEARCH_CANCEL,
  CORE_INTEGRATION_MODEL_GATEWAY_CREDENTIAL_PROBE_CANCEL,
  CORE_PULL_REQUEST_COMMIT_MESSAGES_GENERATE_CANCEL,
  CORE_SUMMARY_REGENERATE_CANCEL,
  CORE_WORKSPACE_ITEM_IMPORT_CANCEL,
  CORE_WORKSPACE_ITEM_ROLLBACK_PROMOTED_CANCEL,
  CORE_WORKTREE_BRANCH_NAMING_RUN_CANCEL,
  CORE_WORKTREE_SUMMARY_REFRESH_CANCEL,
  CORE_WORKSPACE_HOME_ENVIRONMENT_DISCOVER_CANCEL,
  CORE_WORKSPACE_WORKTREE_ENVIRONMENT_DISCOVER_CANCEL,
  WORKER_GIT_BRANCH_LIST_CANCEL,
  CANOPY_OVERLOAD_MESSAGE,
  CoreRuntimeHealthGetResultSchema,
  CoreRuntimeInitializeParamsSchema,
  CoreRuntimeManifestGetResultSchema,
  CanopyErrorPayloadSchema,
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
  encodeCanopyError,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CanopyJsonRpcId,
  type CanopyJsonRpcMessage,
  type CanopyJsonRpcRequest,
  type CanopyStreamCursor,
  type CoreRuntimeInitializeResult,
} from '@canopy/protocol/canopy-core';

import type {
  CanopyOverloadShape,
  RuntimeOperation,
} from '../../kernel/operation-registry';
import {
  attachDispatcherPreAdmissionToken,
  consumeDispatcherNotAdmittedError,
  releaseDispatcherPreAdmissionToken,
} from '../../runtime/dispatcher';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  canopyDeadlineExceededError,
  canopyInternalError,
  canopyInvalidArgumentError,
  canopyNotAdmittedError,
  canopyPermissionDeniedError,
} from '../../runtime/errors';
import { hostExecutionOption } from '../../runtime/host-execution';
import { streamPositionBefore } from '../../runtime/stream-position';
import type { CanopyDispatcher } from '../../runtime/types';
import type {
  PlatformByteStream,
  PlatformEndpointListener,
  PlatformPipePeer,
} from '../../platform/platform-services';
import {
  CANOPY_SYSTEM_CLOCK,
  createCanopyLeaseRegistry,
  createCanopyObligationRegistry,
  startCanopyIdleGrace,
  type CanopyClientLeaseView,
  type CanopyDaemonClock,
  type CanopyIdleGraceOptions,
  type CanopyLeaseEnd,
  type CanopyLeaseOptions,
  type CanopyLeaseRegistry,
  type CanopyObligationRegistry,
} from './leases';
import type { CanopyOwnerProofVerifier } from './owner-proof';
import type {
  CanopyOwnerClaimPeer,
  CanopyOwnerHandover,
} from './owner-handover';
import { createCanopyLeaseRegistrations } from './registrations';
import {
  CANOPY_DEFAULT_MAX_CHANNELS_PER_LEASE,
  createCanopyChannelRegistry,
  type CanopyChannelOptions,
  type CanopyChannelRegistry,
} from './channels';

const INITIALIZE = 'core.runtime.initialize';
const HEALTH = 'core.runtime.health.get';
const MANIFEST = 'core.runtime.manifest.get';
const CLAIM_OWNER = 'core.runtime.claimOwner';
const LEASE_GRANT = 'core.client.manage';
const RUNTIME_READ_GRANT = 'core.runtime.read';
const LEASE_OPERATIONS = [
  'core.client.lease.acquire',
  'core.client.lease.renew',
  'core.client.lease.release',
  'core.client.capabilities.register',
] as const;
type LeaseOperation = (typeof LEASE_OPERATIONS)[number];
/**
 * Served here, where each connection's streams are, for every connection
 * that may hold a lease: control-plane streams are lease-bound. Ownership is
 * the connection alone, never `core.events.read`, so it stays served without
 * W5 events and under a split worker (CAN-8067).
 */
const UNSUBSCRIBE = 'core.events.unsubscribe';
/**
 * CAN-10106: requests that keep or end a connection's own lease and streams
 * stay served when ordinary requests fill the in-flight limit, within a
 * small headroom: open streams hold their slots, so a socket at the limit
 * would otherwise lose its lease to a refused renew.
 */
const LIMIT_EXEMPT_METHODS: ReadonlySet<string> = new Set([
  'core.client.lease.acquire',
  'core.client.lease.renew',
  'core.client.lease.release',
  UNSUBSCRIBE,
  'core.events.ack',
  // CAN-9905: wire cancel for in-flight auto-delete mutations stays served
  // within the bounded headroom when ordinary requests fill the socket,
  // while still running through initialize, peer, grant, and lease checks.
  'core.workEntry.autoDelete.cancel',
]);
const LIMIT_EXEMPT_HEADROOM = 16;
// Platform streams accept bounded writes; larger frames are written in slices.
const MAX_STREAM_WRITE_BYTES = 64 * 1024;

/**
 * Queries that take a connection-local cancel notification, by operation
 * (CAN-9912 branch list, CAN-9199 transcript search). Each request gets its
 * own abort joined into its handler's signal.
 */
const CANCELLABLE_QUERIES: ReadonlyMap<string, string> = new Map([
  ['worker.git.branch.list', WORKER_GIT_BRANCH_LIST_CANCEL],
  ['core.chat.transcript.search', CORE_CHAT_TRANSCRIPT_SEARCH_CANCEL],
  // CAN-9912: an abandoned discovery stops its provider process.
  [
    'core.workspace.homeEnvironment.discover',
    CORE_WORKSPACE_HOME_ENVIRONMENT_DISCOVER_CANCEL,
  ],
  [
    'core.workspace.worktreeEnvironment.discover',
    CORE_WORKSPACE_WORKTREE_ENVIRONMENT_DISCOVER_CANCEL,
  ],
]);
/** Instructions that take a request-scoped cancel the same way (CAN-9912). */
const CANCELLABLE_INSTRUCTIONS: ReadonlyMap<string, string> = new Map([
  ['core.catalog.entry.import', CORE_CATALOG_ENTRY_IMPORT_CANCEL],
  ['core.workspace.item.import', CORE_WORKSPACE_ITEM_IMPORT_CANCEL],
  [
    'core.workspace.item.rollbackPromoted',
    CORE_WORKSPACE_ITEM_ROLLBACK_PROMOTED_CANCEL,
  ],
  ['core.summary.regenerate', CORE_SUMMARY_REGENERATE_CANCEL],
  ['core.worktree.summary.refresh', CORE_WORKTREE_SUMMARY_REFRESH_CANCEL],
  [
    'core.pullRequest.commitMessages.generate',
    CORE_PULL_REQUEST_COMMIT_MESSAGES_GENERATE_CANCEL,
  ],
  ['core.worktree.branchNaming.run', CORE_WORKTREE_BRANCH_NAMING_RUN_CANCEL],
  // CAN-10598: an abandoned gateway re-probe never sends the key.
  [
    'core.integration.modelGateway.credential.probe',
    CORE_INTEGRATION_MODEL_GATEWAY_CREDENTIAL_PROBE_CANCEL,
  ],
]);
const CANCEL_NOTIFICATIONS: ReadonlySet<string> = new Set([
  ...CANCELLABLE_QUERIES.values(),
  ...CANCELLABLE_INSTRUCTIONS.values(),
]);

/** Per-connection identity handed to the host's caller policy. */
export interface CanopyControlConnectionIdentity {
  readonly connectionId: string;
  readonly lease: CanopyClientLeaseView | null;
  /** The connection proved the daemon's owner secret at initialize (CAN-5771). */
  readonly owner: boolean;
  /** A non-owner connection proved it comes from the launching desktop. */
  readonly peer: boolean;
  /** The window a non-owner connection's ticket admitted it as (CAN-8039). */
  readonly window: CanopyControlWindowIdentity | null;
}

/** One renderer window, as its single-use ticket admitted it. */
export interface CanopyControlWindowIdentity {
  readonly windowInstanceId: string;
  /** The client lease that issued the ticket; its end closes the connection. */
  readonly issuerLeaseId: string;
}

/** Redeems `client.windowTicket` in `core.runtime.initialize` (CAN-8039). */
export interface CanopyWindowTicketVerifier {
  /**
   * The window a presented ticket admits, consuming it; null for a bad,
   * replayed or expired ticket. `ticket` is as sent, of any type.
   */
  redeem(ticket: unknown): CanopyControlWindowIdentity | null;
  /** Fires when a window instance ends, so its connections close. */
  onWindowEnded(listener: (windowInstanceId: string) => void): () => void;
}

export type CanopyControlPlaneConnectionOptions = Omit<
  CanopyFramedConnectionOptions,
  'role' | 'auth'
>;

export interface CanopyDaemonControlPlaneOptions {
  /** `CanopyDaemonPublication` satisfies this; the publication keeps endpoint lifetime. */
  readonly binding: {
    readonly listener: PlatformEndpointListener<unknown>;
    readonly auth: CanopyFramedAuthOptions;
  };
  /** The kernel's dispatcher and operation registry (`CanopyRuntime`). */
  readonly dispatcher: CanopyDispatcher;
  /**
   * `declaresMeta` operations get `_meta` in params as well as in metadata,
   * as their params schema requires; the rest get it split off.
   */
  readonly operations: readonly (Pick<
    RuntimeOperation,
    'name' | 'kind' | 'declaresMeta'
  > &
    Partial<RuntimeOperation>)[];
  /** Trusted host policy: principal and grants for an authenticated connection. */
  readonly callerFor: (
    connection: CanopyControlConnectionIdentity,
  ) => CanopyCallerDescriptor;
  /** Admits owner connections; without it every owner proof is refused (CAN-5771). */
  readonly ownerProof?: CanopyOwnerProofVerifier;
  /**
   * Lets a same-user reopened desktop take over from a dead owner (CAN-6986).
   * Each owner-proved connection holds its owner lease while open
   * (CAN-10553), so `ownerProof` must be this handover's verifier.
   */
  readonly ownerHandover?: CanopyOwnerHandover;
  /**
   * CAN-5865 L10: the daemon's proof of its spawn secret for a proven
   * desktop peer's `client.serverChallenge`, sent as
   * `authentication.serverProof`; null withholds it. Never asked for owner,
   * ordinary or window connections.
   */
  readonly serverProof?: (
    connectionId: string,
    challenge: string,
  ) => string | null;
  /** Reads an accepted local socket's kernel peer credentials (CAN-6986). */
  readonly socketPeer?: (fd: number) => CanopyConnectionPeer | null;
  /**
   * Windows: reads an accepted named-pipe stream's client identity, which the
   * pipe addon records after first input, so it is read at claim time.
   */
  readonly pipePeer?: (stream: PlatformByteStream) => PlatformPipePeer | null;
  /** The dispatch tag principal of a connection's calls; undefined keeps the caller's own. */
  readonly dispatchTagPrincipalFor?: (
    connection: CanopyControlConnectionIdentity,
  ) => string | undefined;
  /** Admits window connections; without it every window ticket is refused. */
  readonly windowTickets?: CanopyWindowTicketVerifier;
  /**
   * Trusted host policy: the only operations a connection may reach, or
   * undefined for every operation its grants allow. It narrows the advertised
   * set, which is what the connection is served, and never widens it.
   */
  readonly operationsFor?: (
    connection: CanopyControlConnectionIdentity,
  ) => ReadonlySet<string> | undefined;
  readonly buildVersion: string;
  readonly leases?: CanopyLeaseOptions;
  /** Negotiates lease-bound opaque byte channels; no kinds are enabled by default. */
  readonly channels?: CanopyChannelOptions;
  readonly idleGrace?: CanopyIdleGraceOptions;
  /** Called once when the idle grace elapses; the host runs the phased stop. */
  readonly onIdle: () => void;
  /**
   * Called once when the accept loop fails before the plane closes
   * (CAN-7116). No new client can connect, while held leases would keep the
   * daemon alive, so the host runs the phased stop and its supervisor starts
   * a fresh daemon.
   */
  readonly onAcceptFailed?: () => void;
  readonly connection?: CanopyControlPlaneConnectionOptions;
  /** Requests served at once per connection; excess fails `resource_exhausted`. */
  readonly maxActiveRequests?: number;
  /**
   * Operations served only while this connection holds a live client lease.
   * Admission and the reply follow the lease's bound connection, never a
   * declared label, a caller descriptor, or a payload claim.
   */
  readonly leaseBoundOperations?: readonly string[];
  /**
   * Lease-bound keyed operations requiring `same_idempotency_key` rather
   * than `never` after a fence (W5 DM-5 #4; entry q-22(d)). Hosts must qualify
   * real-result replay before granting production callers.
   */
  readonly sameKeyFencedOperations?: readonly string[];
  /**
   * Fits a query or instruction reply to what this connection's client said
   * it decodes (`client.capabilities` in `core.runtime.initialize`), so an
   * additive field reaches only clients that understand it.
   */
  readonly fitReply?: CanopyControlReplyFit;
  /**
   * Fits every refusal this plane sends, from a dispatched operation, the
   * plane itself or a stream's end, with {@link fitErrorReference} for the
   * connection's announced capabilities (CAN-8606). Errors sent before a
   * request is parsed, when no capabilities exist yet, are left as they are.
   */
  readonly errorReferences?: boolean;
  readonly clock?: CanopyDaemonClock;
}

/** Per-connection reply fitting; both halves see the client's capabilities. */
export interface CanopyControlReplyFit {
  result(
    method: string,
    result: unknown,
    clientCapabilities: ReadonlySet<string>,
  ): unknown;
  error(
    method: string,
    error: CanopyErrorPayload,
    clientCapabilities: ReadonlySet<string>,
  ): CanopyErrorPayload;
}

/** Applies each fit in turn, so independent additive fields fit together. */
export function composeCanopyControlReplyFits(
  ...fits: readonly CanopyControlReplyFit[]
): CanopyControlReplyFit {
  return {
    result: (method, result, capabilities) =>
      fits.reduce(
        (fitted, fit) => fit.result(method, fitted, capabilities),
        result,
      ),
    error: (method, error, capabilities) =>
      fits.reduce(
        (fitted, fit) => fit.error(method, fitted, capabilities),
        error,
      ),
  };
}

/**
 * Failure references on refusals (CAN-8606): a client that announced
 * {@link CORE_ERROR_REFERENCE_CAPABILITY} gets the reference the failure was
 * recorded with, or a new one when nothing recorded it, so every reply
 * carries exactly one. Any other client gets none.
 */
function fitErrorReference(
  error: CanopyErrorPayload,
  capabilities: ReadonlySet<string>,
): CanopyErrorPayload {
  if (capabilities.has(CORE_ERROR_REFERENCE_CAPABILITY))
    return error.referenceId === undefined
      ? { ...error, referenceId: createErrorReferenceId() }
      : error;
  if (error.referenceId === undefined) return error;
  const fitted: CanopyErrorPayload = { ...error };
  delete fitted.referenceId;
  return fitted;
}

/** {@link fitErrorReference} as a reply fit. */
export const canopyErrorReferenceFit: CanopyControlReplyFit = {
  result: (_method, result) => result,
  error: (_method, error, capabilities) =>
    fitErrorReference(error, capabilities),
};

export interface CanopyDaemonControlPlane {
  readonly leases: CanopyLeaseRegistry;
  readonly obligations: CanopyObligationRegistry;
  /** Stops serving and closes every connection; the listener stays with its owner. */
  close(): Promise<void>;
}

/** What one plane instance needs to serve its connections. */
type CanopyControlServingOptions = Pick<
  CanopyDaemonControlPlaneOptions,
  | 'dispatcher'
  | 'operations'
  | 'callerFor'
  | 'ownerProof'
  | 'ownerHandover'
  | 'serverProof'
  | 'dispatchTagPrincipalFor'
  | 'windowTickets'
  | 'operationsFor'
  | 'buildVersion'
  | 'leases'
  | 'channels'
  | 'connection'
  | 'maxActiveRequests'
  | 'leaseBoundOperations'
  | 'sameKeyFencedOperations'
  | 'fitReply'
  | 'errorReferences'
  | 'clock'
>;

export interface CanopyControlStreamOptions extends Omit<
  CanopyControlServingOptions,
  'callerFor' | 'windowTickets' | 'operationsFor' | 'serverProof'
> {
  /** One stream the host admitted before serving; it still runs the D3 handshake. */
  readonly stream: PlatformByteStream;
  readonly auth: CanopyFramedAuthOptions;
  /** Fixed at admission and used for every request; the connection never changes it. */
  readonly caller: CanopyCallerDescriptor;
  /** The daemon plane's obligations: held for the session so it cannot idle-stop. */
  readonly obligations: Pick<CanopyObligationRegistry, 'hold'>;
}

export interface CanopyControlStreamSession {
  /** Settles once the session has ended and released its obligation. */
  readonly done: Promise<void>;
  /** Ends the session and closes its stream. */
  close(): Promise<void>;
}

/** Adapts a pull-based platform stream to the duplex the framed codec reads. */
function platformStreamDuplex(stream: PlatformByteStream): Duplex {
  return new Duplex({
    read(): void {
      stream.read().then(
        (bytes) => this.push(bytes === null ? null : Buffer.from(bytes)),
        () => this.destroy(),
      );
    },
    write(chunk: Buffer, _encoding, callback): void {
      void (async (): Promise<void> => {
        for (let at = 0; at < chunk.length; at += MAX_STREAM_WRITE_BYTES)
          await stream.write(chunk.subarray(at, at + MAX_STREAM_WRITE_BYTES));
      })().then(
        () => callback(),
        () => callback(new Error('Stream write failed.')),
      );
    },
    final(callback): void {
      stream.close().then(
        () => callback(),
        () => callback(),
      );
    },
    destroy(error, callback): void {
      stream.close().then(
        () => callback(error),
        () => callback(error),
      );
    },
  });
}

/** The kernel's peer credentials for an accepted local socket, or null. */
function streamPeer(
  stream: PlatformByteStream,
  read: (fd: number) => CanopyConnectionPeer | null,
): CanopyConnectionPeer | null {
  const fd = stream.descriptor?.();
  if (fd === undefined) return null;
  try {
    return read(fd);
  } catch {
    return null;
  }
}

/**
 * A pipe stream's client identity when asked, never earlier: the addon records
 * it only after the client's first input. A throwing read is no peer.
 */
function streamPipePeer(
  stream: PlatformByteStream,
  read: (stream: PlatformByteStream) => PlatformPipePeer | null,
): () => CanopyOwnerClaimPeer | null {
  return () => {
    try {
      const pipe = read(stream);
      return pipe ? { pipe } : null;
    } catch {
      return null;
    }
  };
}

/**
 * Accepts every stream from `listener` and runs the D3 server handshake on
 * it. Only authenticated connections reach `onConnection`; a failed
 * handshake has already closed its stream. With `pipePeer`, each connection
 * also gets its stream's deferred client identity read (CAN-6986).
 */
export function acceptCanopyFramedConnections(options: {
  readonly listener: PlatformEndpointListener<unknown>;
  readonly auth: CanopyFramedAuthOptions;
  readonly connection?: CanopyControlPlaneConnectionOptions;
  readonly onConnection: (
    connection: CanopyFramedConnection,
    claimPeer?: () => CanopyOwnerClaimPeer | null,
  ) => void;
  readonly socketPeer?: (fd: number) => CanopyConnectionPeer | null;
  readonly pipePeer?: (stream: PlatformByteStream) => PlatformPipePeer | null;
}): { readonly done: Promise<void> } {
  const accept = async (stream: PlatformByteStream): Promise<void> => {
    const duplex = platformStreamDuplex(stream);
    const { pipePeer } = options;
    try {
      options.onConnection(
        await createCanopyFramedConnection(duplex, {
          maxMessageBytes: CANOPY_MAX_MESSAGE_BYTES,
          ...options.connection,
          role: 'server',
          auth: options.auth,
          ...(options.socketPeer && {
            peer: streamPeer(stream, options.socketPeer),
          }),
        }),
        ...(pipePeer ? [streamPipePeer(stream, pipePeer)] : []),
      );
    } catch {
      duplex.destroy();
    }
  };
  const done = (async (): Promise<void> => {
    for await (const stream of options.listener.connections())
      void accept(stream);
  })();
  return { done };
}

function without(value: object, key: string): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([name]) => name !== key),
  );
}

/**
 * The dispatcher's metadata rules for the operations the control plane
 * serves itself: schema, idempotency-key presence and an elapsed deadline.
 */
function admitMetadata(
  metadata: unknown,
  kind: 'query' | 'keyed' | 'inherent',
): void {
  const parsed = (
    kind === 'query'
      ? CanopyQueryRequestMetadataSchema
      : CanopyRequestMetadataSchema
  ).safeParse(metadata ?? {});
  if (!parsed.success)
    throw canopyInvalidArgumentError('Invalid request metadata.');
  const keyed =
    'idempotencyKey' in parsed.data && parsed.data.idempotencyKey !== undefined;
  if (kind === 'keyed' && !keyed)
    throw canopyInvalidArgumentError('An idempotency key is required.');
  if (kind === 'inherent' && keyed)
    throw canopyInvalidArgumentError('An idempotency key is not allowed.');
  const { deadlineAt } = parsed.data;
  if (deadlineAt !== undefined && Date.parse(deadlineAt) <= Date.now())
    throw canopyDeadlineExceededError(undefined, {
      kind: kind === 'keyed' ? 'same_idempotency_key' : 'same_request',
    });
}

// Bare: with no operation's error schema here, a diagnostic could make the
// client reject the error as undeclared. Handler failures already carry one.
function errorPayload(error: unknown): CanopyOperationError['payload'] {
  return error instanceof CanopyOperationError
    ? error.payload
    : canopyInternalError().payload;
}

// Lease codes are outside the leased operations' error schemas; an operation
// declaring `core.runtime.notAdmitted` gets that code (`canopyNotAdmittedError`).
const LEASE_REQUIRED: CanopyErrorPayload = {
  kind: 'not_found',
  message: DAEMON_LEASE_REQUIRED_MESSAGE,
  retry: { kind: 'never' },
};
const OWNER_REFUSED: CanopyErrorPayload = {
  kind: 'unauthenticated',
  message: 'The owner proof was refused.',
  retry: { kind: 'never' },
};
const WINDOW_REFUSED: CanopyErrorPayload = {
  kind: 'unauthenticated',
  message: 'The window ticket was refused.',
  retry: { kind: 'never' },
};
const WINDOW_ENDED: CanopyErrorPayload = {
  kind: 'permission_denied',
  message: 'This window connection was revoked.',
  retry: { kind: 'never' },
};
// Each fenced call's retry is its operation's (`sameKeyFencedOperations`).
const LEASE_FENCED: Readonly<
  Record<CanopyLeaseEnd | 'moved', Omit<CanopyErrorPayload, 'retry'>>
> = {
  released: { kind: 'cancelled', message: 'The client lease was released.' },
  evicted: { kind: 'not_found', message: 'The client lease expired.' },
  moved: {
    kind: 'failed_precondition',
    message: 'The client lease moved to another connection.',
  },
};

/**
 * Binds one leased call to the lease held at admission: its signal aborts
 * when that lease ends or rebinds elsewhere, and `refusal` re-checks the
 * holder synchronously, so a late result is never sent on a fenced lease.
 * Known cost: the bundled worker is not told to stop, so a fenced read runs
 * on and holds an in-process request slot until it settles or its deadline.
 */
function fenceLeasedCall(
  leases: CanopyLeaseRegistry,
  connectionId: string,
  retry: CanopyErrorPayload['retry'],
  declaresNotAdmitted: boolean,
): {
  /** The lease this call was admitted under. */
  readonly leaseId: string;
  readonly signal: AbortSignal;
  refusal(): CanopyOperationError | null;
  dispose(): void;
} {
  const lease = leases.lease(connectionId);
  if (!lease) throw canopyNotAdmittedError(LEASE_REQUIRED, declaresNotAdmitted);
  const { leaseId } = lease;
  const controller = new AbortController();
  let ended: CanopyLeaseEnd | 'moved' | null = null;
  const end = (reason: CanopyLeaseEnd | 'moved'): void => {
    ended ??= reason;
    controller.abort();
  };
  const offEnd = leases.onEnd((view, reason) => {
    if (view.leaseId === leaseId) end(reason);
  });
  const offChange = leases.onChange(() => {
    if (leases.holder(leaseId) !== connectionId) end('moved');
  });
  return {
    leaseId,
    signal: controller.signal,
    refusal: (): CanopyOperationError | null => {
      // `holder` evicts an expired lease on access, which records the end first.
      if (leases.holder(leaseId) !== connectionId) end('moved');
      return ended
        ? new CanopyOperationError({ ...LEASE_FENCED[ended], retry })
        : null;
    },
    dispose: (): void => {
      offEnd();
      offChange();
    },
  };
}

function selectProtocolVersion(
  offered: readonly number[],
  supported: readonly number[],
): number | null {
  const common = offered.filter((version) => supported.includes(version));
  return common.length ? Math.max(...common) : null;
}

/** `client.ownerProof` as sent, of any type; undefined when absent (CAN-5771). */
function ownerProofOf(params: Record<string, unknown>): unknown {
  const client = params.client;
  if (typeof client !== 'object' || client === null || Array.isArray(client))
    return undefined;
  return Object.prototype.hasOwnProperty.call(client, 'ownerProof')
    ? Reflect.get(client, 'ownerProof')
    : undefined;
}

/** `client.desktopPeerProof` as sent, of any type; undefined when absent. */
function desktopPeerProofOf(params: Record<string, unknown>): unknown {
  const client = params.client;
  if (typeof client !== 'object' || client === null || Array.isArray(client))
    return undefined;
  return Object.prototype.hasOwnProperty.call(client, 'desktopPeerProof')
    ? Reflect.get(client, 'desktopPeerProof')
    : undefined;
}

/** `client.serverChallenge` as sent, of any type; undefined when absent (CAN-5865 L10). */
function serverChallengeOf(params: Record<string, unknown>): unknown {
  const client = params.client;
  if (typeof client !== 'object' || client === null || Array.isArray(client))
    return undefined;
  return Object.prototype.hasOwnProperty.call(client, 'serverChallenge')
    ? Reflect.get(client, 'serverChallenge')
    : undefined;
}

/** 32 random bytes as unpadded base64url. */
const SERVER_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

function withDispatchTagPrincipal(
  caller: CanopyCallerDescriptor,
  dispatchTagPrincipal: string | undefined,
): CanopyCallerDescriptor {
  return dispatchTagPrincipal === undefined
    ? caller
    : { ...caller, dispatchTagPrincipal };
}

/** `client.windowTicket` as sent, of any type; undefined when absent (CAN-8039). */
function windowTicketOf(params: Record<string, unknown>): unknown {
  const client = params.client;
  if (typeof client !== 'object' || client === null || Array.isArray(client))
    return undefined;
  return Object.prototype.hasOwnProperty.call(client, 'windowTicket')
    ? Reflect.get(client, 'windowTicket')
    : undefined;
}

/** Serves one authenticated connection until it closes. */
function serveControlConnection(
  connection: CanopyFramedConnection,
  options: CanopyControlServingOptions,
  leases: CanopyLeaseRegistry,
  channels: CanopyChannelRegistry,
  registrations: ReturnType<typeof createCanopyLeaseRegistrations>,
  planeSignal: AbortSignal,
  claimPeer?: () => CanopyOwnerClaimPeer | null,
): void {
  const kinds = new Map(options.operations.map((op) => [op.name, op.kind]));
  const declaringMeta: ReadonlySet<string> = new Set(
    options.operations.filter((op) => op.declaresMeta).map((op) => op.name),
  );
  const declaringNotAdmitted: ReadonlySet<string> = new Set(
    options.operations
      .filter((op) => op.declaresNotAdmitted === true)
      .map((op) => op.name),
  );
  const paramsFor = (request: CanopyJsonRpcRequest): Record<string, unknown> =>
    declaringMeta.has(request.method)
      ? request.params
      : without(request.params, '_meta');
  const leaseBound: ReadonlySet<string> = new Set(
    options.leaseBoundOperations ?? [],
  );
  const sameKeyFenced: ReadonlySet<string> = new Set(
    options.sameKeyFencedOperations ?? [],
  );
  const ouPayload: CanopyErrorPayload = {
    kind: 'unavailable',
    message: 'The outcome is unknown.',
    code: CANOPY_OUTCOME_UNKNOWN_CODE,
    retry: { kind: 'never' },
  };
  // The fitter gets a detached copy, so one that edits it in place and then
  // fails never corrupts the original the caller falls back to.
  const fitErr = (m: string, e: unknown): unknown =>
    options.fitReply && e instanceof CanopyOperationError
      ? new CanopyOperationError(
          options.fitReply.error(
            m,
            detachedPayload(e.payload),
            clientCapabilities,
          ),
          e.runtimeCause,
        )
      : e;
  const ouOps = new Set<string>();
  const overloadByMethod = new Map<string, CanopyOverloadShape>();
  for (const o of options.operations) {
    if (
      o.kind === 'instruction' &&
      o.declaresOutcomeUnknown &&
      o.idempotency !== 'keyed' &&
      !sameKeyFenced.has(o.name)
    )
      ouOps.add(o.name);
    if (o.overload !== undefined) overloadByMethod.set(o.name, o.overload);
    else if (o.kind === 'instruction' && o.idempotency === 'keyed')
      overloadByMethod.set(o.name, {
        kind: 'resource_exhausted',
        retry: { kind: 'same_idempotency_key', delayMs: 100 },
      });
  }
  const channelKinds = options.channels?.kinds ?? {};
  const mayOpenChannel = (
    caller: CanopyCallerDescriptor,
    kind: string,
  ): boolean =>
    caller.grants.includes(LEASE_GRANT) &&
    (channelKinds[kind]?.requiredGrants ?? []).every((grant) =>
      caller.grants.some((held) => held === grant),
    );
  /** This connection's negotiated manifest; nothing outside it is served. */
  let advertised: ReadonlySet<string> = new Set();
  let clientCapabilities: ReadonlySet<string> = new Set();
  const referenced = (error: CanopyErrorPayload): CanopyErrorPayload =>
    options.errorReferences
      ? fitErrorReference(error, clientCapabilities)
      : error;
  let advertisedChannelKinds: ReadonlySet<string> = new Set();
  let owner = false;
  let peer = false;
  let windowIdentity: CanopyControlWindowIdentity | null = null;
  const identity = (): CanopyControlConnectionIdentity => ({
    connectionId: connection.connectionId,
    lease: leases.lease(connection.connectionId),
    owner,
    peer,
    window: windowIdentity,
  });
  const restricted = (): ReadonlySet<string> | undefined =>
    options.operationsFor?.(identity());
  let initialization: 'none' | 'pending' | 'done' = 'none';
  let ownedLeaseId: string | null = null;
  /**
   * Drops for this connection's open streams, by subscription id. Bounded by
   * the lease's stream registrations, since each stream holds one.
   */
  const subscriptions = new Map<string, () => void>();
  // Request ids are local to this connection. Bound by maxActive (plus the
  // lease and unsubscribe headroom) and
  // populated synchronously before dispatch yields to the receive loop.
  const cancellable = new Map<
    CanopyJsonRpcId,
    { readonly cancel: string; readonly controller: AbortController }
  >();
  let active = 0;
  const maxActive = options.maxActiveRequests ?? DEFAULT_MAX_ACTIVE_REQUESTS;
  const send = (message: CanopyJsonRpcMessage): Promise<void> =>
    connection.send(message).catch((error: unknown) => {
      // Refused before a byte was written, such as a result larger than the
      // client reassembles: the request is still answered.
      if (
        connection.signal.aborted ||
        !(error instanceof CanopyTransportError) ||
        !('id' in message) ||
        'error' in message
      )
        return;
      return connection
        .send({
          jsonrpc: '2.0',
          id: message.id,
          error: encodeCanopyError(error.payload),
        })
        .catch(() => undefined);
    });
  const fail = (id: CanopyJsonRpcId, error: unknown): Promise<void> =>
    send({
      jsonrpc: '2.0',
      id,
      error: encodeCanopyError(referenced(errorPayload(error))),
    });
  const offEvicted = registrations.onEvicted((event) => {
    if (event.leaseId === ownedLeaseId)
      void send({
        jsonrpc: '2.0',
        method: 'core.client.lease.evicted',
        params: event,
      });
  });
  const offOwner = leases.onChange(() => {
    if (ownedLeaseId && leases.holder(ownedLeaseId) !== connection.connectionId)
      ownedLeaseId = null;
  });
  connection.signal.addEventListener(
    'abort',
    () => {
      offEvicted();
      offOwner();
    },
    { once: true },
  );
  /** A window connection lives only as long as its window and issuing lease. */
  const endWithWindow = ({
    windowInstanceId,
    issuerLeaseId,
  }: CanopyControlWindowIdentity): void => {
    const end = (): void => connection.close(WINDOW_ENDED);
    const offLease = leases.onEnd((view) => {
      if (view.leaseId === issuerLeaseId) end();
    });
    const offWindow = options.windowTickets?.onWindowEnded((ended) => {
      if (ended === windowInstanceId) end();
    });
    connection.signal.addEventListener(
      'abort',
      () => {
        offLease();
        offWindow?.();
      },
      { once: true },
    );
  };

  const refusal = (
    kind:
      | 'failed_precondition'
      | 'capability_unavailable'
      | 'permission_denied'
      | 'internal',
    message: string,
  ): CanopyErrorPayload => ({ kind, message, retry: { kind: 'never' } });
  connection.onChannel(
    (channel) => {
      if (!channels.track(connection.connectionId, channel)) return;
      // Admission ran in this same turn, so both are present.
      const lease = leases.lease(connection.connectionId);
      const consumer = channelKinds[channel.kind];
      try {
        if (!lease || !consumer) throw new Error('Channel admission changed.');
        consumer.accept(channel, {
          connectionId: connection.connectionId,
          lease,
          caller: options.callerFor(identity()),
        });
      } catch {
        channel.close(refusal('internal', 'The channel consumer failed.'));
      }
    },
    {
      admit: (attempt) => {
        if (initialization !== 'done')
          return refusal(
            'failed_precondition',
            'Call core.runtime.initialize first.',
          );
        if (!advertisedChannelKinds.has(attempt.kind))
          return refusal(
            'capability_unavailable',
            `Channel kind ${attempt.kind} is not available on this connection.`,
          );
        // Grants can change after initialize; dispatcher calls re-check too.
        // An operation allowlist names no channel, so it opens none.
        if (
          restricted() !== undefined ||
          !mayOpenChannel(options.callerFor(identity()), attempt.kind)
        )
          return refusal(
            'permission_denied',
            `The caller may not open ${attempt.kind} channels.`,
          );
        return channels.admit(connection.connectionId, attempt.leaseId);
      },
    },
  );

  const initialize = async (
    request: CanopyJsonRpcRequest,
    caller: CanopyCallerDescriptor,
  ): Promise<CoreRuntimeInitializeResult> => {
    admitMetadata(request.params._meta, 'query');
    const params = CoreRuntimeInitializeParamsSchema.safeParse(
      without(request.params, '_meta'),
    );
    if (!params.success)
      throw canopyInvalidArgumentError('Invalid core.runtime.initialize.');
    clientCapabilities = new Set(params.data.client.capabilities);
    // Additive: a client that reassembles message parts says how large.
    const { maxMessageBytes } = params.data.client;
    if (
      typeof maxMessageBytes === 'number' &&
      Number.isSafeInteger(maxMessageBytes) &&
      maxMessageBytes > 0
    )
      connection.allowPeerMessageBytes?.(maxMessageBytes);
    // Initialize requires no grant, so the runtime reads run with runtime-read
    // added; advertised availability is still judged on the caller's grants.
    const reader: CanopyCallerDescriptor = {
      ...caller,
      grants: caller.grants.includes(RUNTIME_READ_GRANT)
        ? caller.grants
        : [...caller.grants, RUNTIME_READ_GRANT],
    };
    const { runtime } = CoreRuntimeHealthGetResultSchema.parse(
      await options.dispatcher.query(HEALTH, {}, { caller: reader }),
    );
    const selected = selectProtocolVersion(
      params.data.client.protocolVersions,
      runtime.protocolVersions,
    );
    if (selected === null)
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message:
          'Protocol version mismatch: restart the daemon or update this client.',
        code: 'core.runtime.invalidState',
        details: {
          supportedProtocolVersions: runtime.protocolVersions,
          action: 'restart_or_update',
        },
        retry: { kind: 'never' },
      });
    const manifest = CoreRuntimeManifestGetResultSchema.parse(
      await options.dispatcher.query(
        MANIFEST,
        { includeUnavailable: true },
        { caller: reader },
      ),
    );
    const allowed = restricted();
    const permitted = (name: string): boolean =>
      allowed === undefined || allowed.has(name);
    const reachable = manifest.operations.filter(
      ({ name, requiredGrants }) =>
        permitted(name) &&
        requiredGrants.every((grant) =>
          caller.grants.some((held) => held === grant),
        ),
    );
    const channelKindsForCaller = Object.keys(channelKinds)
      .sort()
      .filter((name) => allowed === undefined && mayOpenChannel(caller, name));
    advertisedChannelKinds = new Set(channelKindsForCaller);
    const channelLimits = resolveCanopyChannelLimits(options.connection ?? {});
    return {
      runtime: { ...runtime, buildVersion: options.buildVersion },
      selectedProtocolVersion: selected,
      capabilities: {
        operations: [
          ...reachable
            .filter(({ kind }) => kind !== 'stream')
            .map(({ name }) => name),
          ...(caller.grants.includes(LEASE_GRANT)
            ? [...LEASE_OPERATIONS, UNSUBSCRIBE].filter(permitted)
            : []),
          ...(options.ownerHandover && !owner && windowIdentity === null
            ? [CLAIM_OWNER]
            : []),
        ],
        events: [],
        streams: reachable
          .filter(({ kind }) => kind === 'stream')
          .map(({ name }) => name),
        channels: channelKindsForCaller,
        // What the client may ask for above version 1 (protocol rule 5).
        schemaRevisions: Object.fromEntries(
          reachable.flatMap(({ name, schemaRevision }) =>
            typeof schemaRevision === 'number' ? [[name, schemaRevision]] : [],
          ),
        ),
      },
      limits: {
        ...(connection.maxMessageBytes !== undefined && {
          maxMessageBytes: connection.maxMessageBytes,
        }),
        channels: {
          maxChannelsPerLease: channels.maxChannelsPerLease,
          maxChunkBytes: channelLimits.maxChunkBytes,
          maxBufferedChunks: channelLimits.maxBufferedChunks,
          maxBufferedBytes: channelLimits.maxBufferedBytes,
        },
      },
      authentication: {
        required: true,
        methods: [],
        ...withServerProof(request.params),
      },
    };
  };

  /** Only a proven desktop peer, not a window, with a well-formed challenge. */
  const withServerProof = (
    params: Record<string, unknown>,
  ): { readonly serverProof?: string } => {
    const challenge = serverChallengeOf(params);
    if (
      !options.serverProof ||
      !peer ||
      owner ||
      windowIdentity !== null ||
      typeof challenge !== 'string' ||
      !SERVER_CHALLENGE.test(challenge)
    )
      return {};
    let serverProof: unknown;
    try {
      serverProof = options.serverProof(connection.connectionId, challenge);
    } catch {
      return {};
    }
    return typeof serverProof === 'string' ? { serverProof } : {};
  };

  const lease = (
    method: LeaseOperation,
    request: CanopyJsonRpcRequest,
    caller: CanopyCallerDescriptor,
  ): unknown => {
    if (!caller.grants.includes(LEASE_GRANT))
      throw canopyPermissionDeniedError();
    const definitions = CORE_TRANSPORT_INSTRUCTION_DEFINITIONS;
    const invalid = (): CanopyOperationError =>
      canopyInvalidArgumentError(`Invalid ${method} params.`);
    const { connectionId } = connection;
    if (method === 'core.client.capabilities.register') {
      admitMetadata(request.params._meta, 'keyed');
      const params = definitions[method].params.safeParse(request.params);
      if (!params.success) throw invalid();
      return registrations.register(connectionId, params.data);
    }
    if (method === 'core.client.lease.acquire') {
      admitMetadata(request.params._meta, 'keyed');
      const params = definitions[method].params.safeParse(request.params);
      if (!params.success) throw invalid();
      const acquired = leases.acquire(connectionId, params.data);
      ownedLeaseId = acquired.leaseId;
      return acquired;
    }
    // Only keyed acquire carries request metadata in its params schema.
    admitMetadata(request.params._meta, 'inherent');
    const body = without(request.params, '_meta');
    if (method === 'core.client.lease.renew') {
      const params = definitions[method].params.safeParse(body);
      if (!params.success) throw invalid();
      return leases.renew(connectionId, params.data);
    }
    if (!definitions[method].params.safeParse(body).success) throw invalid();
    const disposition = registrations.disposition(connectionId);
    return {
      released: leases.release(connectionId),
      ...disposition,
    };
  };

  /** Only this connection's open streams; anything else answers false. */
  const unsubscribe = (
    request: CanopyJsonRpcRequest,
  ): { unsubscribed: boolean } => {
    admitMetadata(request.params._meta, 'inherent');
    const params = CORE_TRANSPORT_INSTRUCTION_DEFINITIONS[
      UNSUBSCRIBE
    ].params.safeParse(without(request.params, '_meta'));
    if (!params.success)
      throw canopyInvalidArgumentError(`Invalid ${UNSUBSCRIBE} params.`);
    const drop = subscriptions.get(params.data.subscriptionId);
    drop?.();
    return { unsubscribed: drop !== undefined };
  };

  const stream = async (
    request: CanopyJsonRpcRequest,
    caller: CanopyCallerDescriptor,
  ): Promise<void> => {
    const { id, method } = request;
    const fence = leaseBound.has(method)
      ? fenceLeasedCall(
          leases,
          connection.connectionId,
          { kind: 'never' },
          declaringNotAdmitted.has(method),
        )
      : null;
    let registration: ReturnType<typeof registrations.beginStream> | undefined;
    let finished = false;
    const finish = (disconnected: boolean): void => {
      if (finished || !registration) return;
      finished = true;
      registration.finish(disconnected);
    };
    let dropped = false;
    let openSent = false;
    let wrote = false;
    let forget: (() => void) | undefined;
    const closeOnUndeliveredEnd = (
      sendError: unknown,
      fallback: CanopyErrorPayload,
    ): void => {
      if (connection.signal.aborted) return;
      const payload =
        sendError instanceof CanopyTransportError
          ? sendError.payload
          : fallback;
      connection.close(referenced(payload));
    };
    try {
      registration = registrations.beginStream(
        connection.connectionId,
        method,
        String(id),
      );
      const streamCaller = options.dispatchTagPrincipalFor
        ? withDispatchTagPrincipal(
            caller,
            options.dispatchTagPrincipalFor(identity()),
          )
        : caller;
      const preOpenRefusal = fence?.refusal();
      if (preOpenRefusal) throw preOpenRefusal;
      const signals = [connection.signal, registration.signal];
      if (fence) signals.push(fence.signal);
      const handle = await options.dispatcher.openStream(
        method,
        paramsFor(request),
        {
          caller: streamCaller,
          ...(fence && { lease: { leaseId: fence.leaseId } }),
          metadata: request.params._meta,
          signal: AbortSignal.any(signals),
        },
      );
      registration.attach(() => handle.close());
      const sendGuarded = (message: CanopyJsonRpcMessage): Promise<void> => {
        wrote = false;
        return connection.send(message, {
          beforeWrite: (): void => {
            const refused = fence?.refusal();
            if (refused) throw refused;
            wrote = true;
          },
        });
      };
      // Checked in the same turn and re-checked in beforeWrite before bytes go out.
      const openRefusal = fence?.refusal();
      if (openRefusal) throw openRefusal;
      const { subscriptionId } = handle.openResult;
      // Unsubscribed: the frame loop sends nothing more, not even the end
      // frame the close appends, and the registration's slot frees now.
      forget = (): void => void subscriptions.delete(subscriptionId);
      subscriptions.set(subscriptionId, () => {
        dropped = true;
        subscriptions.delete(subscriptionId);
        handle.close();
        finish(false);
      });
      await sendGuarded({ jsonrpc: '2.0', id, result: handle.openResult });
      openSent = true;
      let delivered: CanopyStreamCursor | undefined;
      const endFenced = (
        cursor: CanopyStreamCursor,
        error: CanopyErrorPayload,
      ): Promise<void> => {
        forget?.();
        finish(connection.signal.aborted);
        return connection
          .send({
            jsonrpc: '2.0',
            method: `${method}.end`,
            params: {
              subscriptionId,
              cursor,
              outcome: error.kind === 'cancelled' ? 'cancelled' : 'error',
              error: referenced(error),
            },
          })
          .catch((sendError: unknown) => {
            closeOnUndeliveredEnd(sendError, error);
          });
      };
      // Pulling applies the dispatcher's bounded buffer as backpressure.
      for await (const frame of handle.frames) {
        if (dropped) break;
        const fenced = fence?.refusal();
        if (fenced)
          return await endFenced(
            frame.kind === 'item'
              ? streamPositionBefore(
                  frame.cursor,
                  delivered,
                  handle.openResult.acceptedCursor,
                )
              : (delivered ?? handle.openResult.acceptedCursor ?? frame.cursor),
            fenced.payload,
          );
        if (frame.kind === 'item') {
          const refusal = await sendGuarded({
            jsonrpc: '2.0',
            method: `${method}.item`,
            params: {
              subscriptionId,
              cursor: frame.cursor,
              itemId: `item-${frame.cursor.sequence}`,
              occurredAt: new Date(
                (options.clock ?? CANOPY_SYSTEM_CLOCK).now(),
              ).toISOString(),
              item: frame.item,
            },
          }).then(
            () => null,
            (error: unknown) => {
              if (wrote || connection.signal.aborted) throw error;
              const live = fence?.refusal();
              if (live) return live.payload;
              if (!(error instanceof CanopyTransportError)) throw error;
              return error.payload;
            },
          );
          if (refusal === null) {
            delivered = frame.cursor;
            continue;
          }
          if (dropped) break;
          // Refused before a byte was written, such as an item larger than
          // the client joins: only this stream ends, typed (CAN-5684), at
          // the position before the refused item so a resume reads it again.
          return await endFenced(
            streamPositionBefore(
              frame.cursor,
              delivered,
              handle.openResult.acceptedCursor,
            ),
            fence?.refusal()?.payload ?? refusal,
          );
        } else {
          let sendError: unknown = null;
          const refusal = await sendGuarded({
            jsonrpc: '2.0',
            method: `${method}.end`,
            params: {
              subscriptionId,
              ...without(frame, 'kind'),
              ...(frame.error && { error: referenced(frame.error) }),
            },
          }).then(
            () => null,
            (error: unknown) => {
              sendError = error;
              return wrote || connection.signal.aborted
                ? null
                : (fence?.refusal()?.payload ?? null);
            },
          );
          if (refusal && !dropped)
            return await endFenced(
              delivered ?? handle.openResult.acceptedCursor ?? frame.cursor,
              refusal,
            );
          if (sendError !== null && !dropped)
            closeOnUndeliveredEnd(
              sendError,
              frame.error ?? canopyInternalError().payload,
            );
        }
      }
    } catch (error) {
      if (!openSent && !wrote) throw fence?.refusal() ?? error;
      if (!dropped)
        closeOnUndeliveredEnd(
          error,
          fence?.refusal()?.payload ?? canopyInternalError().payload,
        );
    } finally {
      forget?.();
      finish(connection.signal.aborted);
      fence?.dispose();
    }
  };

  /** One query or instruction; a lease-bound call is fenced to its admitted lease. */
  const dispatch = async (
    request: CanopyJsonRpcRequest,
    query: boolean,
    caller: CanopyCallerDescriptor,
  ): Promise<void> => {
    const { id, method } = request;
    const { [CANOPY_HOST_EXECUTION_MEMBER]: execution, ...params } =
      paramsFor(request);
    const cancel = (query ? CANCELLABLE_QUERIES : CANCELLABLE_INSTRUCTIONS).get(
      method,
    );
    const cancellation = cancel === undefined ? null : new AbortController();
    if (cancellation && cancellable.has(id))
      throw canopyInvalidArgumentError('Duplicate cancellable request id.');
    const fence = leaseBound.has(method)
      ? fenceLeasedCall(
          leases,
          connection.connectionId,
          sameKeyFenced.has(method)
            ? { kind: 'same_idempotency_key' }
            : { kind: 'never' },
          declaringNotAdmitted.has(method),
        )
      : null;
    if (cancel !== undefined && cancellation)
      cancellable.set(id, { cancel, controller: cancellation });
    try {
      const signals = [connection.signal];
      if (fence) signals.push(fence.signal);
      if (cancellation) signals.push(cancellation.signal);
      const call = {
        caller,
        metadata: request.params._meta,
        signal:
          signals.length === 1 ? connection.signal : AbortSignal.any(signals),
        // The admitting lease, for handlers that bind state to it (E2-G).
        ...(fence && { lease: { leaseId: fence.leaseId } }),
        ...(options.dispatchTagPrincipalFor && {
          caller: withDispatchTagPrincipal(
            caller,
            options.dispatchTagPrincipalFor(identity()),
          ),
        }),
        // Same-host input for this request only; the dispatcher refuses it
        // on operations that do not accept it (CAN-5496).
        ...hostExecutionOption(execution),
      };
      const [taggedCall, admissionToken] =
        attachDispatcherPreAdmissionToken(call);
      let result: unknown;
      try {
        result = query
          ? await options.dispatcher.query(method, params, taggedCall)
          : await options.dispatcher.instruction(method, params, taggedCall);
      } catch (error) {
        const fenced = fence?.refusal();
        const trustedPayload = consumeDispatcherNotAdmittedError(
          error,
          admissionToken,
          method,
        );
        const tracked = !query && ouOps.has(method);
        let refusal: unknown;
        if (trustedPayload !== null) {
          refusal = canopyNotAdmittedError(
            trustedPayload,
            tracked || declaringNotAdmitted.has(method),
          );
        } else {
          let safeError: unknown = error;
          if (error instanceof CanopyOperationError) {
            const parsed = CanopyErrorPayloadSchema.safeParse(error.payload);
            safeError = parsed.success
              ? new CanopyOperationError(parsed.data, error.runtimeCause)
              : canopyInternalError(
                  'The operation returned an invalid error.',
                  error,
                );
          }
          const spoofed =
            safeError instanceof CanopyOperationError &&
            (safeError.payload.code === CANOPY_NOT_ADMITTED_CODE ||
              (safeError.payload.kind === 'not_found' &&
                safeError.payload.message === DAEMON_LEASE_REQUIRED_MESSAGE));
          const p = tracked ? safeError : (fenced ?? safeError);
          refusal = p;
          if (
            p instanceof CanopyOperationError &&
            p.payload.code === CANOPY_OUTCOME_UNKNOWN_CODE
          )
            refusal = new CanopyOperationError(
              { ...p.payload, kind: 'unavailable', retry: { kind: 'never' } },
              p.runtimeCause,
            );
          else if (tracked && (fenced || spoofed))
            refusal = new CanopyOperationError(ouPayload);
        }
        throw fitErr(method, refusal);
      } finally {
        releaseDispatcherPreAdmissionToken(admissionToken);
      }
      // Checked in the same turn as the send, so no lease change slips between.
      const refused = fence?.refusal();
      if (refused)
        throw query || !ouOps.has(method)
          ? refused
          : fitErr(method, new CanopyOperationError(ouPayload));
      return await send({
        jsonrpc: '2.0',
        id,
        result: options.fitReply
          ? options.fitReply.result(method, result, clientCapabilities)
          : result,
      });
    } finally {
      if (cancellation) cancellable.delete(id);
      fence?.dispose();
    }
  };

  const serve = async (request: CanopyJsonRpcRequest): Promise<void> => {
    const { id, method } = request;
    const kind = kinds.get(method);
    const leaseMethod = LEASE_OPERATIONS.find((name) => name === method);
    if (
      initialization === 'done' &&
      method !== INITIALIZE &&
      method !== UNSUBSCRIBE &&
      !leaseMethod &&
      method !== CLAIM_OWNER &&
      !kind
    )
      return send({
        jsonrpc: '2.0',
        id,
        error: {
          code: CANOPY_JSON_RPC_PROTOCOL_ERROR_CODES.methodNotFound,
          message: `Unknown method ${method}.`,
        },
      });
    if (method === INITIALIZE && initialization === 'none') {
      const claimed = ownerProofOf(request.params);
      if (claimed !== undefined) {
        if (
          typeof claimed !== 'string' ||
          options.ownerProof?.verify(connection.connectionId, claimed) !== true
        ) {
          initialization = 'pending';
          await fail(id, new CanopyOperationError(OWNER_REFUSED));
          connection.close(OWNER_REFUSED);
          return;
        }
        owner = true;
      }
      // A failed peer proof is not an error: the connection stays ordinary.
      const peerClaim = desktopPeerProofOf(request.params);
      peer =
        !owner &&
        typeof peerClaim === 'string' &&
        options.ownerProof?.verifyPeer(connection.connectionId, peerClaim) ===
          true;
      // Both proofs belong to this owner generation. Only owner connections
      // renew the lease, but a swap must also retire its desktop peers.
      if ((owner || peer) && options.ownerHandover) {
        const unsubscribe = options.ownerHandover.onSwap(() =>
          connection.close(OWNER_REFUSED),
        );
        connection.signal.addEventListener('abort', unsubscribe, {
          once: true,
        });
      }
      const ticket = windowTicketOf(request.params);
      if (ticket !== undefined) {
        // Redeemed even when refused below, so no ticket is tried twice.
        const admitted = options.windowTickets?.redeem(ticket) ?? null;
        // A ticket only narrows: never beside an owner proof, never ignored.
        if (owner || admitted === null) {
          owner = false;
          peer = false;
          initialization = 'pending';
          await fail(id, new CanopyOperationError(WINDOW_REFUSED));
          connection.close(WINDOW_REFUSED);
          return;
        }
        windowIdentity = admitted;
        endWithWindow(admitted);
      }
      // CAN-10553: the owner lease counts this connection until it closes.
      // Reported in the same turn as the proof, so it counts for the
      // generation it proved and never for a later owner's.
      if (owner && options.ownerHandover) {
        const closed = options.ownerHandover.ownerConnected();
        if (connection.signal.aborted) closed();
        else
          connection.signal.addEventListener('abort', closed, { once: true });
      }
    }
    try {
      const caller = options.callerFor(identity());
      if (method === INITIALIZE) {
        if (initialization !== 'none')
          throw new CanopyOperationError({
            kind: 'failed_precondition',
            message: 'The connection is already initialized.',
            retry: { kind: 'never' },
          });
        initialization = 'pending';
        const result = await initialize(request, caller).catch(
          async (error: unknown) => {
            await fail(id, error);
            // A version mismatch fails the whole connection closed.
            connection.close(errorPayload(error));
            return null;
          },
        );
        if (!result) return;
        advertised = new Set([
          ...result.capabilities.operations,
          ...result.capabilities.streams,
        ]);
        initialization = 'done';
        return await send({ jsonrpc: '2.0', id, result });
      }
      if (initialization !== 'done')
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          message: 'Call core.runtime.initialize first.',
          retry: { kind: 'never' },
        });
      if (!advertised.has(method)) throw canopyPermissionDeniedError();
      if (method === CLAIM_OWNER && options.ownerHandover)
        return await send({
          jsonrpc: '2.0',
          id,
          result: await options.ownerHandover.claim({
            // Windows reads the pipe client now, after its input; POSIX
            // read the kernel's credentials at accept.
            peer: claimPeer ? claimPeer() : connection.peer,
            secret: request.params.secret,
          }),
        });
      if (leaseMethod)
        return await send({
          jsonrpc: '2.0',
          id,
          result: lease(leaseMethod, request, caller),
        });
      if (method === UNSUBSCRIBE)
        return await send({ jsonrpc: '2.0', id, result: unsubscribe(request) });
      if (kind !== 'stream')
        return await dispatch(request, kind === 'query', caller);
      return await stream(request, caller);
    } catch (error) {
      return fail(id, error);
    }
  };

  void (async (): Promise<void> => {
    try {
      for (;;) {
        const message = await connection.receive().catch(() => null);
        if (!message || planeSignal.aborted) break;
        if (!('method' in message)) continue;
        if (!('id' in message)) {
          // Accept cancellation even at the in-flight limit. No tombstones:
          // a late notification cannot affect a future request.
          // A cancel aborts only a request of its own operation, so a search
          // cancel never stops a branch list and the other way around.
          if (CANCEL_NOTIFICATIONS.has(message.method)) {
            const { requestId } = message.params;
            if (
              typeof requestId === 'number' ||
              typeof requestId === 'string'
            ) {
              const pending = cancellable.get(requestId);
              if (pending?.cancel === message.method)
                pending.controller.abort();
            }
          }
          continue;
        }
        if (
          active >=
          maxActive +
            (LIMIT_EXEMPT_METHODS.has(message.method)
              ? LIMIT_EXEMPT_HEADROOM
              : 0)
        ) {
          // Awaited, so a peer that stops reading stops being read.
          const shape = overloadByMethod.get(message.method);
          const overload = canopyNotAdmittedError(
            {
              kind: shape?.kind ?? 'resource_exhausted',
              message: CANOPY_OVERLOAD_MESSAGE,
              retry: shape
                ? { ...shape.retry }
                : { kind: 'same_request', delayMs: 100 },
            },
            declaringNotAdmitted.has(message.method) ||
              ouOps.has(message.method),
          );
          let fitted: CanopyOperationError = overload;
          try {
            const candidate = fitErr(message.method, overload);
            if (candidate instanceof CanopyOperationError) fitted = candidate;
          } catch {
            // Contain fitting failures at saturation so the overload refusal is
            // still sent and the receive loop stays alive.
          }
          await fail(message.id, fitted);
          continue;
        }
        active += 1;
        void serve(message).finally(() => {
          active -= 1;
        });
      }
    } finally {
      // Detached only once frames buffered before the close have been served:
      // lease operations apply synchronously, so a release sent just before
      // hanging up ends the lease as released, and an acquire starts the grace.
      leases.detach(connection.connectionId);
    }
  })();
}

/** A copy of a validated payload that shares no object with it. */
function detachedPayload(payload: CanopyErrorPayload): CanopyErrorPayload {
  const copy: unknown = JSON.parse(JSON.stringify(payload));
  return CanopyErrorPayloadSchema.parse(copy);
}

/**
 * One plane instance's leases, registrations, channels and connections.
 * Instances share nothing, so a second instance never sees the first's state.
 */
function createControlServing(options: CanopyControlServingOptions): {
  readonly leases: CanopyLeaseRegistry;
  readonly serve: (
    connection: CanopyFramedConnection,
    claimPeer?: () => CanopyOwnerClaimPeer | null,
  ) => void;
  readonly close: () => void;
} {
  const clock = options.clock ?? CANOPY_SYSTEM_CLOCK;
  const { maxActiveRequests } = options;
  if (
    maxActiveRequests !== undefined &&
    (!Number.isSafeInteger(maxActiveRequests) || maxActiveRequests < 1)
  )
    throw new RangeError('maxActiveRequests must be a positive integer.');
  const leases = createCanopyLeaseRegistry(options.leases, clock);
  const registrations = createCanopyLeaseRegistrations(leases);
  // A lease never gets more channels than one connection may hold.
  const channels = createCanopyChannelRegistry(leases, {
    maxChannelsPerLease: Math.min(
      options.channels?.maxChannelsPerLease ??
        CANOPY_DEFAULT_MAX_CHANNELS_PER_LEASE,
      resolveCanopyChannelLimits(options.connection).maxChannels,
    ),
  });
  const connections = new Set<CanopyFramedConnection>();
  const closing = new AbortController();
  return {
    leases,
    serve: (connection, claimPeer): void => {
      if (closing.signal.aborted) return connection.close();
      connections.add(connection);
      connection.signal.addEventListener(
        'abort',
        () => connections.delete(connection),
        { once: true },
      );
      serveControlConnection(
        connection,
        options,
        leases,
        channels,
        registrations,
        closing.signal,
        claimPeer,
      );
    },
    close: (): void => {
      if (closing.signal.aborted) return;
      closing.abort();
      connections.forEach((connection) => connection.close());
      channels.close();
      registrations.close();
      leases.close();
    },
  };
}

/**
 * The daemon control plane (doc 17 §W2): authenticated framed connections,
 * per-connection `core.runtime.initialize` negotiation, connection-bound
 * client leases, and the idle grace that asks the host to stop.
 */
export function serveCanopyDaemonControlPlane(
  options: CanopyDaemonControlPlaneOptions,
): CanopyDaemonControlPlane {
  const serving = createControlServing(options);
  const obligations = createCanopyObligationRegistry();
  const idle = startCanopyIdleGrace(
    serving.leases,
    obligations,
    options.onIdle,
    options.idleGrace,
    options.clock ?? CANOPY_SYSTEM_CLOCK,
  );
  let closed = false;
  acceptCanopyFramedConnections({
    listener: options.binding.listener,
    auth: options.binding.auth,
    connection: options.connection,
    onConnection: serving.serve,
    ...(options.socketPeer && { socketPeer: options.socketPeer }),
    ...(options.pipePeer && { pipePeer: options.pipePeer }),
  }).done.catch(() => {
    if (!closed) options.onAcceptFailed?.();
  });
  return {
    leases: serving.leases,
    obligations,
    close: (): Promise<void> => {
      closed = true;
      idle.close();
      serving.close();
      return Promise.resolve();
    },
  };
}

/**
 * Serves one stream the host admitted out of band as its own plane instance:
 * every request runs as the admitted caller, never through `callerFor`. The
 * daemon plane's obligation is held from this call until the session ends.
 */
export function serveCanopyControlStream(
  options: CanopyControlStreamOptions,
): CanopyControlStreamSession {
  const { caller } = options;
  const serving = createControlServing({
    dispatcher: options.dispatcher,
    operations: options.operations,
    callerFor: () => caller,
    buildVersion: options.buildVersion,
    leases: options.leases,
    channels: options.channels,
    connection: options.connection,
    maxActiveRequests: options.maxActiveRequests,
    leaseBoundOperations: options.leaseBoundOperations,
    sameKeyFencedOperations: options.sameKeyFencedOperations,
    fitReply: options.fitReply,
    clock: options.clock,
  });
  const release = options.obligations.hold('control stream');
  let settle = (): void => undefined;
  const done = new Promise<void>((resolve) => {
    settle = resolve;
  });
  let ended = false;
  const end = (): void => {
    if (ended) return;
    ended = true;
    serving.close();
    release();
    settle();
  };
  const duplex = platformStreamDuplex(options.stream);
  let connected = false;
  void (async (): Promise<void> => {
    try {
      const connection = await createCanopyFramedConnection(duplex, {
        maxMessageBytes: CANOPY_MAX_MESSAGE_BYTES,
        ...options.connection,
        role: 'server',
        auth: options.auth,
      });
      if (ended) return connection.close();
      connected = true;
      serving.serve(connection);
      connection.signal.addEventListener('abort', end, { once: true });
      if (connection.signal.aborted) end();
    } catch {
      duplex.destroy();
      end();
    }
  })();
  return {
    done,
    close: (): Promise<void> => {
      // A served connection closes with the serving state; a handshake does not.
      if (!connected) duplex.destroy();
      end();
      return done;
    },
  };
}
