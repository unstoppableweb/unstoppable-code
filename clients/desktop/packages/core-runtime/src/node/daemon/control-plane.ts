import {
  APP_STREAM_REQUEST_HEADROOM,
  DEFAULT_LEASE_STREAM_LIMIT,
  DEFAULT_MAX_ACTIVE_REQUESTS,
} from './limits';
import { Buffer } from 'node:buffer';
import { Duplex } from 'node:stream';
import {
  CANOPY_DEFAULT_MAX_FRAME_BYTES,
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
  CORE_RUNTIME_CLAIM_OWNER_REFUSE_WHILE_OWNER_RUNS_REVISION,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_HANDOFF_SUMMARY_CANCEL,
  CORE_PLAN_FILE_PREPARE_CANCEL,
  CORE_PLAN_FILE_MATERIALIZE_CANCEL,
  CORE_CATALOG_ENTRY_IMPORT_CANCEL,
  CORE_CHAT_TOOL_OUTPUT_READ_CANCEL,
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
import {
  canopyScopedRefusal,
  withCanopyScopedAccess,
  type CanopyScopedAccess,
} from '../../runtime/scoped-access';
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
const UNSUBSCRIBE = 'core.events.unsubscribe';
const LIMIT_EXEMPT_METHODS: ReadonlySet<string> = new Set([
  'core.client.lease.acquire',
  'core.client.lease.renew',
  'core.client.lease.release',
  UNSUBSCRIBE,
  'core.events.ack',
  'core.workEntry.autoDelete.cancel',
]);
const LIMIT_EXEMPT_HEADROOM = 16;
const REVOKED_CLOSE_MS = 5_000;
const APPROVAL_LIMIT_MS = 10_000;
const SCOPED_MAX_MESSAGE_BYTES = CANOPY_DEFAULT_MAX_FRAME_BYTES;
const SCOPED_MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
const SCOPED_MAX_BUFFERED_MESSAGES = 256;
const SCOPED_MAX_ACTIVE_REQUESTS =
  DEFAULT_LEASE_STREAM_LIMIT + APP_STREAM_REQUEST_HEADROOM;
const MAX_STREAM_WRITE_BYTES = 64 * 1024;

const CANCELLABLE_QUERIES: ReadonlyMap<string, string> = new Map([
  ['worker.git.branch.list', WORKER_GIT_BRANCH_LIST_CANCEL],
  ['core.chat.transcript.search', CORE_CHAT_TRANSCRIPT_SEARCH_CANCEL],
  ['core.chat.toolOutput.read', CORE_CHAT_TOOL_OUTPUT_READ_CANCEL],
  [
    'core.workspace.homeEnvironment.discover',
    CORE_WORKSPACE_HOME_ENVIRONMENT_DISCOVER_CANCEL,
  ],
  [
    'core.workspace.worktreeEnvironment.discover',
    CORE_WORKSPACE_WORKTREE_ENVIRONMENT_DISCOVER_CANCEL,
  ],
]);
const CANCELLABLE_INSTRUCTIONS: ReadonlyMap<string, string> = new Map([
  ['core.chat.handoffSummary.generate', CORE_CHAT_HANDOFF_SUMMARY_CANCEL],
  ['core.plan.fileSystemInstruction.prepare', CORE_PLAN_FILE_PREPARE_CANCEL],
  ['core.plan.file.materialize', CORE_PLAN_FILE_MATERIALIZE_CANCEL],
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
  [
    'core.integration.modelGateway.credential.probe',
    CORE_INTEGRATION_MODEL_GATEWAY_CREDENTIAL_PROBE_CANCEL,
  ],
]);
const CANCEL_NOTIFICATIONS: ReadonlySet<string> = new Set([
  ...CANCELLABLE_QUERIES.values(),
  ...CANCELLABLE_INSTRUCTIONS.values(),
]);

export interface CanopyControlConnectionIdentity {
  readonly connectionId: string;
  readonly lease: CanopyClientLeaseView | null;
  readonly owner: boolean;
  readonly peer: boolean;
  readonly window: CanopyControlWindowIdentity | null;
  readonly livingPeer?: () => CanopyConnectionPeer | null;
}

export interface CanopyControlWindowIdentity {
  readonly windowInstanceId: string;
  readonly issuerLeaseId: string;
}

export interface CanopyWindowTicketVerifier {
  redeem(ticket: unknown): CanopyControlWindowIdentity | null;
  onWindowEnded(listener: (windowInstanceId: string) => void): () => void;
}

export type CanopyControlPlaneConnectionOptions = Omit<
  CanopyFramedConnectionOptions,
  'role' | 'auth'
>;

export interface CanopyDaemonControlPlaneOptions {
  readonly binding: {
    readonly listener: PlatformEndpointListener<unknown>;
    readonly auth: CanopyFramedAuthOptions;
  };
  readonly dispatcher: CanopyDispatcher;
  readonly operations: readonly (Pick<
    RuntimeOperation,
    'name' | 'kind' | 'declaresMeta'
  > &
    Partial<RuntimeOperation>)[];
  readonly callerFor: (
    connection: CanopyControlConnectionIdentity,
  ) => CanopyCallerDescriptor;
  readonly ownerProof?: CanopyOwnerProofVerifier;
  readonly ownerHandover?: CanopyOwnerHandover;
  readonly serverProof?: (
    connectionId: string,
    challenge: string,
  ) => string | null;
  readonly socketPeer?: (fd: number) => CanopyConnectionPeer | null;
  readonly livingSocketPeer?: (fd: number) => CanopyConnectionPeer | null;
  readonly pipePeer?: (stream: PlatformByteStream) => PlatformPipePeer | null;
  readonly dispatchTagPrincipalFor?: (
    connection: CanopyControlConnectionIdentity,
  ) => string | undefined;
  readonly windowTickets?: CanopyWindowTicketVerifier;
  readonly operationsFor?: (
    connection: CanopyControlConnectionIdentity,
  ) => ReadonlySet<string> | undefined;
  readonly buildVersion: string;
  readonly leases?: CanopyLeaseOptions;
  readonly channels?: CanopyChannelOptions;
  readonly idleGrace?: CanopyIdleGraceOptions;
  readonly obligations?: CanopyObligationRegistry;
  readonly onIdle: () => void;
  readonly onAcceptFailed?: () => void;
  readonly connection?: CanopyControlPlaneConnectionOptions;
  readonly maxActiveRequests?: number;
  readonly leaseBoundOperations?: readonly string[];
  readonly sameKeyFencedOperations?: readonly string[];
  readonly fitReply?: CanopyControlReplyFit;
  readonly errorReferences?: boolean;
  readonly clock?: CanopyDaemonClock;
}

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

export const canopyErrorReferenceFit: CanopyControlReplyFit = {
  result: (_method, result) => result,
  error: (_method, error, capabilities) =>
    fitErrorReference(error, capabilities),
};

export interface CanopyDaemonControlPlane {
  readonly leases: CanopyLeaseRegistry;
  readonly obligations: CanopyObligationRegistry;
  close(): Promise<void>;
}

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

interface CanopyAdmittedStreamOptions extends Omit<
  CanopyControlServingOptions,
  'callerFor' | 'windowTickets' | 'operationsFor' | 'serverProof'
> {
  readonly stream: PlatformByteStream;
  readonly auth: CanopyFramedAuthOptions;
  readonly obligations: Pick<CanopyObligationRegistry, 'hold'>;
}

export interface CanopyControlStreamOptions extends CanopyAdmittedStreamOptions {
  readonly caller: CanopyCallerDescriptor;
}

type CanopyScopedAccessFor = (
  connection: CanopyControlConnectionIdentity,
) => CanopyScopedAccess | null | undefined;

export interface CanopyScopedControlStreamOptions extends CanopyAdmittedStreamOptions {
  readonly scopedAccessFor: CanopyScopedAccessFor;
}

export interface CanopyControlStreamSession {
  readonly done: Promise<void>;
  close(): Promise<void>;
}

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

export function acceptCanopyFramedConnections(options: {
  readonly listener: PlatformEndpointListener<unknown>;
  readonly auth: CanopyFramedAuthOptions;
  readonly connection?: CanopyControlPlaneConnectionOptions;
  readonly onConnection: (
    connection: CanopyFramedConnection,
    claimPeer?: () => CanopyOwnerClaimPeer | null,
  ) => void;
  readonly socketPeer?: (fd: number) => CanopyConnectionPeer | null;
  readonly livingSocketPeer?: (fd: number) => CanopyConnectionPeer | null;
  readonly pipePeer?: (stream: PlatformByteStream) => PlatformPipePeer | null;
}): { readonly done: Promise<void> } {
  const accept = async (stream: PlatformByteStream): Promise<void> => {
    const duplex = platformStreamDuplex(stream);
    const { livingSocketPeer, pipePeer } = options;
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
          ...(livingSocketPeer && {
            livingPeer: (): CanopyConnectionPeer | null =>
              streamPeer(stream, livingSocketPeer),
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

function errorPayload(error: unknown): CanopyOperationError['payload'] {
  return error instanceof CanopyOperationError
    ? error.payload
    : canopyInternalError().payload;
}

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

function fenceLeasedCall(
  leases: CanopyLeaseRegistry,
  connectionId: string,
  retry: CanopyErrorPayload['retry'],
  declaresNotAdmitted: boolean,
  scoped: CanopyScopedAccess | null,
): {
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
      const revoked = scoped?.refusal();
      if (revoked) return revoked;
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

const LEASED_WHEN_SENT: ReadonlyMap<string, string> = new Map([
  ['core.chat.question.respond', 'launchIntent'],
]);

function selectProtocolVersion(
  offered: readonly number[],
  supported: readonly number[],
): number | null {
  const common = offered.filter((version) => supported.includes(version));
  return common.length ? Math.max(...common) : null;
}

function ownerProofOf(params: Record<string, unknown>): unknown {
  const client = params.client;
  if (typeof client !== 'object' || client === null || Array.isArray(client))
    return undefined;
  return Object.prototype.hasOwnProperty.call(client, 'ownerProof')
    ? Reflect.get(client, 'ownerProof')
    : undefined;
}

function desktopPeerProofOf(params: Record<string, unknown>): unknown {
  const client = params.client;
  if (typeof client !== 'object' || client === null || Array.isArray(client))
    return undefined;
  return Object.prototype.hasOwnProperty.call(client, 'desktopPeerProof')
    ? Reflect.get(client, 'desktopPeerProof')
    : undefined;
}

function serverChallengeOf(params: Record<string, unknown>): unknown {
  const client = params.client;
  if (typeof client !== 'object' || client === null || Array.isArray(client))
    return undefined;
  return Object.prototype.hasOwnProperty.call(client, 'serverChallenge')
    ? Reflect.get(client, 'serverChallenge')
    : undefined;
}

const SERVER_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

function withDispatchTagPrincipal(
  caller: CanopyCallerDescriptor,
  dispatchTagPrincipal: string | undefined,
): CanopyCallerDescriptor {
  return dispatchTagPrincipal === undefined
    ? caller
    : { ...caller, dispatchTagPrincipal };
}

function windowTicketOf(params: Record<string, unknown>): unknown {
  const client = params.client;
  if (typeof client !== 'object' || client === null || Array.isArray(client))
    return undefined;
  return Object.prototype.hasOwnProperty.call(client, 'windowTicket')
    ? Reflect.get(client, 'windowTicket')
    : undefined;
}

function serveControlConnection(
  connection: CanopyFramedConnection,
  options: CanopyControlServingOptions,
  leases: CanopyLeaseRegistry,
  channels: CanopyChannelRegistry,
  registrations: ReturnType<typeof createCanopyLeaseRegistrations>,
  planeSignal: AbortSignal,
  claimPeer?: () => CanopyOwnerClaimPeer | null,
  scopedAccessFor?: CanopyScopedAccessFor,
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
  let scoped: CanopyScopedAccess | null = null;
  const identity = (): CanopyControlConnectionIdentity => ({
    connectionId: connection.connectionId,
    lease: leases.lease(connection.connectionId),
    owner,
    peer,
    window: windowIdentity,
    ...(connection.livingPeer && { livingPeer: connection.livingPeer }),
  });
  const callerNow = (): CanopyCallerDescriptor =>
    scoped ? scoped.caller : options.callerFor(identity());
  const restricted = (): ReadonlySet<string> | undefined =>
    scoped ? scoped.operations : options.operationsFor?.(identity());
  let initialization: 'none' | 'pending' | 'done' = 'none';
  let ownedLeaseId: string | null = null;
  const subscriptions = new Map<string, () => void>();
  const cancellable = new Map<
    CanopyJsonRpcId,
    { readonly cancel: string; readonly controller: AbortController }
  >();
  let active = 0;
  let closeWhenIdle: (() => void) | undefined;
  const maxActive = options.maxActiveRequests ?? DEFAULT_MAX_ACTIVE_REQUESTS;
  const send = (message: CanopyJsonRpcMessage): Promise<void> =>
    connection.send(message).catch((error: unknown) => {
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

  const endScoped = (): void => {
    leases.release(connection.connectionId);
    connection.close(canopyScopedRefusal().payload);
  };
  const limitScoped = (delayMs: number): { cancel(): void } => {
    const limit = (options.clock ?? CANOPY_SYSTEM_CLOCK).setTimer(
      endScoped,
      delayMs,
    );
    connection.signal.addEventListener('abort', () => limit.cancel(), {
      once: true,
    });
    return limit;
  };
  const approvalLimit =
    scopedAccessFor && !connection.signal.aborted
      ? limitScoped(APPROVAL_LIMIT_MS)
      : null;

  const endWithApproval = (access: CanopyScopedAccess): void => {
    if (connection.signal.aborted) return;
    const onRevoked = (): void => {
      limitScoped(REVOKED_CLOSE_MS);
      closeWhenIdle = endScoped;
      if (active === 0) endScoped();
    };
    access.signal.addEventListener('abort', onRevoked, { once: true });
    connection.signal.addEventListener(
      'abort',
      () => access.signal.removeEventListener('abort', onRevoked),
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
      const lease = leases.lease(connection.connectionId);
      const consumer = channelKinds[channel.kind];
      try {
        if (!lease || !consumer) throw new Error('Channel admission changed.');
        consumer.accept(channel, {
          connectionId: connection.connectionId,
          lease,
          caller: callerNow(),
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
        if (
          restricted() !== undefined ||
          !mayOpenChannel(callerNow(), attempt.kind)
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
    const { maxMessageBytes } = params.data.client;
    if (
      typeof maxMessageBytes === 'number' &&
      Number.isSafeInteger(maxMessageBytes) &&
      maxMessageBytes > 0
    )
      connection.allowPeerMessageBytes?.(maxMessageBytes);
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
        (scoped !== null ||
          requiredGrants.every((grant) =>
            caller.grants.some((held) => held === grant),
          )),
    );
    const channelKindsForCaller = Object.keys(channelKinds)
      .sort()
      .filter((name) => allowed === undefined && mayOpenChannel(caller, name));
    advertisedChannelKinds = new Set(channelKindsForCaller);
    const channelLimits = resolveCanopyChannelLimits(options.connection ?? {});
    const offersClaim =
      options.ownerHandover !== undefined &&
      !owner &&
      windowIdentity === null &&
      !scoped;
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
          ...(offersClaim ? [CLAIM_OWNER] : []),
        ],
        events: [],
        streams: reachable
          .filter(({ kind }) => kind === 'stream')
          .map(({ name }) => name),
        channels: channelKindsForCaller,
        schemaRevisions: {
          ...Object.fromEntries(
            reachable.flatMap(({ name, schemaRevision }) =>
              typeof schemaRevision === 'number'
                ? [[name, schemaRevision]]
                : [],
            ),
          ),
          ...(offersClaim && {
            [CLAIM_OWNER]:
              CORE_RUNTIME_CLAIM_OWNER_REFUSE_WHILE_OWNER_RUNS_REVISION,
          }),
        },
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
      let acquire = params.data;
      if (scoped) {
        const { clientInstanceId, interfaceKind } = scoped.caller;
        if (interfaceKind === 'worker') throw canopyPermissionDeniedError();
        acquire = { ...acquire, clientInstanceId, interfaceKind };
      }
      const acquired = leases.acquire(connectionId, acquire);
      ownedLeaseId = acquired.leaseId;
      return acquired;
    }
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

  const openStreamOnThisConnection: CanopyDispatcher['openStream'] = (
    method,
    params,
    call,
  ) =>
    options.dispatcher.openStream(
      method,
      params,
      scoped ? withCanopyScopedAccess(call, scoped) : call,
    );

  const stream = async (
    request: CanopyJsonRpcRequest,
    caller: CanopyCallerDescriptor,
  ): Promise<void> => {
    const { id, method } = request;
    const fence =
      scoped || leaseBound.has(method)
        ? fenceLeasedCall(
            leases,
            connection.connectionId,
            { kind: 'never' },
            declaringNotAdmitted.has(method),
            scoped,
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
      const handle = await openStreamOnThisConnection(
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
      const openRefusal = fence?.refusal();
      if (openRefusal) throw openRefusal;
      const { subscriptionId } = handle.openResult;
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
    const leasedParam = LEASED_WHEN_SENT.get(method);
    const fence =
      scoped ||
      (leaseBound.has(method) &&
        (leasedParam === undefined || params[leasedParam] !== undefined))
        ? fenceLeasedCall(
            leases,
            connection.connectionId,
            sameKeyFenced.has(method)
              ? { kind: 'same_idempotency_key' }
              : { kind: 'never' },
            declaringNotAdmitted.has(method),
            scoped,
          )
        : null;
    if (cancel !== undefined && cancellation)
      cancellable.set(id, { cancel, controller: cancellation });
    try {
      const host = hostExecutionOption(execution);
      if (
        method === 'worker.pipeline.execution.start' &&
        host.execution?.pipelineLaunch
      )
        host.execution = {
          ...host.execution,
          pipelineOrigin: {
            desktopPeer: peer && windowIdentity === null && !scoped,
          },
        };
      const signals = [connection.signal];
      if (fence) signals.push(fence.signal);
      if (cancellation) signals.push(cancellation.signal);
      const call = {
        caller,
        metadata: request.params._meta,
        signal:
          signals.length === 1 ? connection.signal : AbortSignal.any(signals),
        ...(fence && { lease: { leaseId: fence.leaseId } }),
        ...(options.dispatchTagPrincipalFor && {
          caller: withDispatchTagPrincipal(
            caller,
            options.dispatchTagPrincipalFor(identity()),
          ),
        }),
        ...host,
      };
      const [taggedCall, admissionToken] = attachDispatcherPreAdmissionToken(
        scoped ? withCanopyScopedAccess(call, scoped) : call,
      );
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
      const peerClaim = desktopPeerProofOf(request.params);
      peer =
        !owner &&
        typeof peerClaim === 'string' &&
        options.ownerProof?.verifyPeer(connection.connectionId, peerClaim) ===
          true;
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
        const admitted = options.windowTickets?.redeem(ticket) ?? null;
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
      if (owner && options.ownerHandover) {
        const closed = options.ownerHandover.ownerConnected();
        if (connection.signal.aborted) closed();
        else
          connection.signal.addEventListener('abort', closed, { once: true });
      }
      if (scopedAccessFor) {
        let access: CanopyScopedAccess | null = null;
        try {
          const approved = scopedAccessFor(identity());
          if (
            approved &&
            !owner &&
            !peer &&
            windowIdentity === null &&
            !approved.refusal()
          )
            access = approved;
        } catch {}
        if (!access) {
          initialization = 'pending';
          const refused = canopyScopedRefusal();
          await fail(id, refused);
          connection.close(refused.payload);
          return;
        }
        scoped = access;
        approvalLimit?.cancel();
        endWithApproval(access);
      }
    }
    try {
      const revoked = scoped?.refusal();
      if (revoked) throw revoked;
      const caller = callerNow();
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
            const shown = scoped?.refusal() ?? error;
            await fail(id, shown);
            connection.close(errorPayload(shown));
            return null;
          },
        );
        if (!result) return;
        const ended = scoped?.refusal();
        if (ended) throw ended;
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
            peer: claimPeer ? claimPeer() : connection.peer,
            secret: request.params.secret,
            refuseWhileOwnerRuns: request.params.refuseWhileOwnerRuns,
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
          } catch {}
          await fail(message.id, fitted);
          continue;
        }
        active += 1;
        void serve(message).finally(() => {
          active -= 1;
          if (active === 0) closeWhenIdle?.();
        });
      }
    } finally {
      leases.detach(connection.connectionId);
    }
  })();
}

function detachedPayload(payload: CanopyErrorPayload): CanopyErrorPayload {
  const copy: unknown = JSON.parse(JSON.stringify(payload));
  return CanopyErrorPayloadSchema.parse(copy);
}

function createControlServing(
  options: CanopyControlServingOptions,
  scopedAccessFor?: CanopyScopedAccessFor,
): {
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
        scopedAccessFor,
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

export function serveCanopyDaemonControlPlane(
  options: CanopyDaemonControlPlaneOptions,
): CanopyDaemonControlPlane {
  const serving = createControlServing(options);
  const obligations = options.obligations ?? createCanopyObligationRegistry();
  const idle = startCanopyIdleGrace(
    serving.leases,
    obligations,
    options.onIdle,
    options.idleGrace,
    options.clock ?? CANOPY_SYSTEM_CLOCK,
  );
  let closed = false;
  const acceptEnded = (): void => {
    if (!closed) options.onAcceptFailed?.();
  };
  void acceptCanopyFramedConnections({
    listener: options.binding.listener,
    auth: options.binding.auth,
    connection: options.connection,
    onConnection: serving.serve,
    ...(options.socketPeer && { socketPeer: options.socketPeer }),
    ...(options.livingSocketPeer && {
      livingSocketPeer: options.livingSocketPeer,
    }),
    ...(options.pipePeer && { pipePeer: options.pipePeer }),
  }).done.then(acceptEnded, acceptEnded);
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

function scopedConnectionOptions(
  connection: CanopyControlPlaneConnectionOptions = {},
): CanopyControlPlaneConnectionOptions {
  const capped = (cap: number, asked = cap): number => Math.min(asked, cap);
  return {
    ...connection,
    maxFrameBytes: capped(SCOPED_MAX_MESSAGE_BYTES, connection.maxFrameBytes),
    maxMessageBytes: capped(
      SCOPED_MAX_MESSAGE_BYTES,
      connection.maxMessageBytes,
    ),
    maxBufferedBytes: capped(
      SCOPED_MAX_BUFFERED_BYTES,
      connection.maxBufferedBytes,
    ),
    maxBufferedMessages: capped(
      SCOPED_MAX_BUFFERED_MESSAGES,
      connection.maxBufferedMessages,
    ),
  };
}

export function serveCanopyControlStream(
  options: CanopyControlStreamOptions | CanopyScopedControlStreamOptions,
): CanopyControlStreamSession {
  const scopedStream = 'scopedAccessFor' in options ? options : null;
  const caller = 'scopedAccessFor' in options ? null : options.caller;
  const connectionOptions = scopedStream
    ? scopedConnectionOptions(options.connection)
    : options.connection;
  const serving = createControlServing(
    {
      dispatcher: options.dispatcher,
      operations: options.operations,
      callerFor: () => {
        if (!caller) throw canopyScopedRefusal();
        return caller;
      },
      buildVersion: options.buildVersion,
      leases: options.leases,
      channels: options.channels,
      connection: connectionOptions,
      maxActiveRequests: scopedStream
        ? Math.min(
            options.maxActiveRequests ?? SCOPED_MAX_ACTIVE_REQUESTS,
            SCOPED_MAX_ACTIVE_REQUESTS,
          )
        : options.maxActiveRequests,
      leaseBoundOperations: options.leaseBoundOperations,
      sameKeyFencedOperations: options.sameKeyFencedOperations,
      fitReply: options.fitReply,
      clock: options.clock,
    },
    scopedStream
      ? (connection): CanopyScopedAccess | null | undefined =>
          scopedStream.scopedAccessFor(connection)
      : undefined,
  );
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
        ...connectionOptions,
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
      if (!connected) duplex.destroy();
      end();
      return done;
    },
  };
}
