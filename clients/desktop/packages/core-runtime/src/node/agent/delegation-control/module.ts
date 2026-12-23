import { createHash } from 'node:crypto';
import type {
  AgentDelegationErrorCode,
  AgentDelegationSnapshot,
} from '@canopy/protocol/delegation';
import type { ManagedDelegationMode } from '@canopy/protocol/delegation/discovery';
import {
  readChatInputDeliveryFailure,
  readChatInputRefusal,
  type ChatInputAdmission,
} from '@canopy/protocol/remote-control/shell/input-delivery';
import {
  CORE_MANAGED_DELEGATION_CONTROL_EXTENSION_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_HOST_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_HOST_STREAM_DEFINITIONS,
  CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
  ManagedDelegationMessageResultSchema,
  WORKER_AGENT_SUBAGENT_CONTROL_INSTRUCTION_DEFINITIONS,
  managedDelegationErrorPayload,
  type ManagedDelegationLifetimeExtendResult,
  type ManagedDelegationPolicyUpdateResult,
  type ManagedDelegationRevokeResult,
  type ManagedDelegationScopeCloseResult,
  type WorkerAgentSubagentInterruptResult,
} from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '../../../index';
import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '../../../storage';
import {
  DelegationHostPortsConflictError,
  installDelegationHostPorts,
  type DelegationHostPorts,
} from '../../chat/delegation/delegation-host-ports';
import type { StoredManagedDelegationMessageResult } from '../../chat/delegation/managed-message-receipt-v2';
import { isValidId } from '../../identifiers';
import { KeyedOutcomes } from '../../operations';
import {
  DelegationControlHostBroker,
  DelegationHostRequestError,
} from './host-broker';
import {
  DelegationLifetimeCancelledError,
  DelegationLifetimeExtender,
} from './lifetime-extend';
import {
  DelegationMessageController,
  type DelegationMessageDeliveryOutcome,
} from './message-control';

const MAX_ANCHOR_ID_LENGTH = 256;
const SAFE_ANCHOR_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

const agentTurnOnly = (what: string) => (): Promise<never> =>
  Promise.reject(
    canopyCapabilityUnavailableError(
      `${what} is made from an agent's own turn; desktop agents use their delegation tools.`,
    ),
  );

function isValidMessageAnchorId(value: string): boolean {
  if (value.length === 0 || value.length > MAX_ANCHOR_ID_LENGTH) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) return false;
  }
  return SAFE_ANCHOR_RE.test(value);
}

function invalidCoreArgument(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'core.managedDelegation.invalidRequest',
    message,
    retry: { kind: 'never' },
  });
}

function invalidWorkerArgument(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'worker.agent.invalidRequest',
    message,
    retry: { kind: 'never' },
  });
}

function assertValidCoreId(value: string, label: string): void {
  if (!isValidId(value)) {
    throw invalidCoreArgument(`Invalid ${label}.`);
  }
}

function assertValidWorkerId(value: string, label: string): void {
  if (!isValidId(value)) {
    throw invalidWorkerArgument(`Invalid ${label}.`);
  }
}

function assertValidWorkerAnchorId(value: string, label: string): void {
  if (!isValidMessageAnchorId(value)) {
    throw invalidWorkerArgument(`Invalid ${label}.`);
  }
}

function normalizeSteeringDelivery(raw: {
  readonly kind: 'accepted' | 'rejected' | 'unknown';
  readonly attemptId: string;
  readonly [key: string]: unknown;
}): ChatInputAdmission | undefined {
  if (raw.kind === 'accepted') {
    return {
      kind: 'accepted',
      attemptId: raw.attemptId,
      ...(typeof raw.providerTurnId === 'string'
        ? { providerTurnId: raw.providerTurnId }
        : {}),
    };
  }
  if (typeof raw.reason !== 'string') return undefined;
  const refusal = readChatInputRefusal(raw.refusal);
  const failure = readChatInputDeliveryFailure(raw.failure);
  return {
    kind: raw.kind,
    attemptId: raw.attemptId,
    reason: raw.reason,
    ...(raw.fallback === 'ordinary' ? { fallback: 'ordinary' as const } : {}),
    ...(refusal !== undefined ? { refusal } : {}),
    ...(failure !== undefined ? { failure } : {}),
  };
}

const WireDelegationSnapshotSchema =
  ManagedDelegationMessageResultSchema.shape.snapshot.unwrap();

function normalizeDelegationWireSnapshot(
  parsed: ReturnType<typeof WireDelegationSnapshotSchema.parse>,
): AgentDelegationSnapshot {
  if (!parsed.control?.steeringDelivery) {
    const { control, ...rest } = parsed;
    if (!control) return rest;
    const { steeringDelivery: ignored, ...controlRest } = control;
    void ignored;
    return { ...rest, control: controlRest };
  }
  const normalizedDelivery = normalizeSteeringDelivery(
    parsed.control.steeringDelivery,
  );
  const { steeringDelivery: ignored, ...controlRest } = parsed.control;
  void ignored;
  return {
    ...parsed,
    control: {
      ...controlRest,
      ...(normalizedDelivery !== undefined
        ? { steeringDelivery: normalizedDelivery }
        : {}),
    },
  };
}

function replayedParams<T extends { readonly _meta: unknown }>(
  params: T,
): Omit<T, '_meta'> {
  const { _meta: metadata, ...rest } = params;
  void metadata;
  return rest;
}

function messageFailureToOperationError(
  result: Extract<StoredManagedDelegationMessageResult, { readonly ok: false }>,
): CanopyOperationError {
  switch (result.code) {
    case 'invalid_request':
      return new CanopyOperationError({
        kind: 'invalid_argument',
        code: 'core.managedDelegation.invalidRequest',
        message: result.error,
        retry: { kind: 'never' },
      });
    case 'not_found':
      return new CanopyOperationError({
        kind: 'not_found',
        code: 'core.managedDelegation.notFound',
        message: result.error,
        retry: { kind: 'never' },
      });
    case 'parent_unavailable':
      return new CanopyOperationError({
        kind: 'not_found',
        code: 'core.managedDelegation.parentUnavailable',
        message: result.error,
        retry: { kind: 'never' },
      });
    case 'busy':
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.managedDelegation.busy',
        message: result.error,
        retry: { kind: 'never' },
      });
    case 'discarded':
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.managedDelegation.discarded',
        message: result.error,
        retry: { kind: 'never' },
      });
    case 'failed':
      return new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.managedDelegation.runtimeError',
        message: result.error,
        retry: { kind: 'never' },
      });
  }
}

/**
 * The owner deduplicates host requests by id. A keyed control derives its id
 * from the caller and idempotency key, so a same-key retry after a lost owner
 * response replays the owner's recorded result rather than running again.
 */
function keyedHostRequestId(
  context: CanopyHandlerContext,
  payload: Readonly<Record<string, unknown>>,
): string | undefined {
  const key = context.metadata.idempotencyKey;
  if (key === undefined) return undefined;
  // Bound to the payload too: a reused key with other parameters is a
  // different request and is never answered from the earlier result.
  const digest = createHash('sha256')
    .update(
      `${context.caller.principalId}\u0000${key}\u0000${JSON.stringify(payload)}`,
    )
    .digest('hex');
  return `dhkey_${digest.slice(0, 48)}`;
}

function stopFailureToOperationError(
  error: string,
  errorCode?: AgentDelegationErrorCode,
  retryable = false,
): CanopyOperationError {
  if (errorCode !== undefined) {
    return new CanopyOperationError(
      managedDelegationErrorPayload(
        // A retryable owner failure (stop-all with delegates still running)
        // stays retryable, so keyed caches let a same-key retry run again.
        { code: errorCode, message: error, retryable },
        'instruction',
      ),
    );
  }
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.managedDelegation.parentUnavailable',
    message: error,
    retry: { kind: 'never' },
  });
}

export type LocalDelegationStopOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly error: string;
      readonly errorCode?: AgentDelegationErrorCode;
      readonly retryable?: boolean;
    };

export type LocalDelegationStopAllOutcome =
  | {
      readonly ok: true;
      readonly stopped: number;
      readonly delegationIds: readonly string[];
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly errorCode?: AgentDelegationErrorCode;
      readonly retryable?: boolean;
    };

/** Optional in-daemon runtime hook once agent-host runs live delegates natively. */
export interface CoreDelegationLocalRuntime {
  message?(
    request: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
      readonly delegationId: string;
      readonly operation: 'follow_up' | 'steer' | 'interrupt';
      readonly message?: string;
      readonly operationId: string;
      readonly expectedStore: 'legacy' | 'stream';
    },
    signal: AbortSignal,
  ): Promise<DelegationMessageDeliveryOutcome | null>;
  stop?(
    request: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
      readonly delegationId: string;
      readonly expectedRunGeneration?: number;
    },
    signal: AbortSignal,
  ): Promise<LocalDelegationStopOutcome | null>;
  stopAll?(
    request: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
    },
    signal: AbortSignal,
  ): Promise<LocalDelegationStopAllOutcome | null>;
  interruptNativeSubagent?(
    request: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
      readonly subagentKind: 'claude-native' | 'codex-native';
      readonly subagentId: string;
    },
    signal: AbortSignal,
  ): Promise<WorkerAgentSubagentInterruptResult | null>;
  updatePolicy?(
    policy: {
      readonly mode?: ManagedDelegationMode;
      readonly maxDepth?: number;
      readonly maxConcurrent?: number;
      readonly lifetimeLimit?: number;
    },
    signal: AbortSignal,
  ): Promise<void>;
  revoke?(harnessId: string | undefined, signal: AbortSignal): Promise<void>;
  closeScope?(
    target: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId?: string;
    },
    signal: AbortSignal,
  ): Promise<void>;
}

export interface CoreDelegationControlModuleOptions {
  /** Optional delegation host ports to install before storage operations run. */
  readonly hostPorts?: DelegationHostPorts;
  /** Resolves `<dataRoot>/(workspaces|app-workspaces)/<projectId>/worktree-data/<key>/delegation`. */
  readonly delegationDirectory: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => string;
  /**
   * Refuses a scope before any directory or storage-key resolution (custom
   * Bots stay with Electron main until Bots admission moves to core-daemon).
   */
  readonly isRefusedScope?: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => boolean;
  /** Checks whether the worktree scope currently exists and is available for lifetime extension. */
  readonly worktreeExists: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => Promise<boolean>;
  /**
   * Validates scope admission and symlink-free ancestors before any message
   * receipt storage read/write (refuses custom Bots and symlinked ancestors).
   */
  readonly validateMessageScope: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => Promise<boolean>;
  /** Reads the configured `managedDelegationLifetimeLimit` preference value. */
  readonly readConfiguredLifetimeLimit: () => Promise<
    | { readonly readable: true; readonly value: unknown }
    | { readonly readable: false }
  >;
  /** Optional daemon-local runtime (for tests or daemon-hosted agent turns). */
  readonly localRuntime?: CoreDelegationLocalRuntime;
  /** Optional measured cap override for lifetime extension. */
  readonly lifetimeCap?: number;
  /** Optional timeout for owner host requests. */
  readonly hostRequestTimeoutMs?: number;
  /**
   * Holds the scope closed (a chat close: its repairs only) from after the
   * idempotency check until the close's drains and owner cleanup settle.
   */
  readonly scopeFence?: DelegationScopeFence;
  /** Ownership rows deciding whether Electron main may still host live delegation. */
  readonly ownership?: readonly StorageOwnershipRow[];
}

type DelegationScopeFence = (
  scope: { readonly projectId: string; readonly worktreeId: string },
  chat: boolean,
) => Promise<() => void>;

export interface CoreDelegationControlModules {
  /** Core-plane `core.managedDelegation.*` control & owner host-request module. */
  readonly coreModule: RuntimeModule;
  /** Worker-plane `worker.agent.subagent.interrupt` module sharing the same owner broker. */
  readonly workerSubagentControlModule: RuntimeModule;
}

/**
 * A failed owner host request as an operation error (CAN-9909). Only "no
 * owner attached" is ownerUnavailable, which the desktop settles in process.
 * A timed-out, full or closed request may still run on the owner, so it is
 * a codeless unavailable retried with the same key, never repeated in process.
 */
export function delegationHostRequestFailure(
  error: DelegationHostRequestError,
  domain: 'core.managedDelegation' | 'worker.agent',
): CanopyOperationError {
  if (error.reason === 'cancelled')
    return new CanopyOperationError({
      kind: 'cancelled',
      message: error.message,
      retry: { kind: 'same_idempotency_key' },
    });
  if (error.reason === 'owner_unavailable')
    return new CanopyOperationError({
      kind: 'unavailable',
      code: `${domain}.ownerUnavailable`,
      message: error.message,
      retry: { kind: 'same_idempotency_key', delayMs: 500 },
    });
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The desktop owner did not settle the request.',
    retry: { kind: 'same_idempotency_key', delayMs: 500 },
  });
}

/**
 * Composes `core.managedDelegation.*` control instructions, proven-owner host
 * request settlement (`core.managedDelegation.hostRequests` /
 * `core.managedDelegation.hostRequest.respond`), and worker-plane native
 * subagent interruption (`worker.agent.subagent.interrupt`) (CAN-9909).
 */
export function createCoreDelegationControlModules(
  options: CoreDelegationControlModuleOptions,
): CoreDelegationControlModules {
  if (options.hostPorts) {
    try {
      installDelegationHostPorts(options.hostPorts);
    } catch (error) {
      // The ports are process-wide. A process that starts a second daemon
      // under another brand (tests) keeps the first install: this module's
      // storage reads only the host OS port, which every daemon shares, and
      // never the brand tool namespace.
      if (!(error instanceof DelegationHostPortsConflictError)) throw error;
    }
  }
  const hostBroker = new DelegationControlHostBroker(
    options.hostRequestTimeoutMs !== undefined
      ? { timeoutMs: options.hostRequestTimeoutMs }
      : undefined,
  );
  const closingScopes = new Map<string, number>();
  /** The same closing fence keyed by worktree scope, readable before any directory resolution. */
  const closingScopeKeys = new Map<string, number>();
  const scopeKeyOf = (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }): string => `${scope.projectId}\u0000${scope.worktreeId}`;
  /**
   * Whether the desktop owner can hold live delegates: every one needs its
   * record written, so only while the rows still admit Electron main.
   */
  const ownerMayHoldDelegates = (): boolean => {
    const decision = evaluateStorageWrite(
      'delegation_records',
      'electron_main',
      options.ownership ?? STORAGE_OWNERSHIP,
    );
    return decision.allowed || decision.reason === 'unknown_namespace';
  };
  const inFlightStopAll = new Map<string, Promise<{ stopped: number }>>();
  const pendingLifetimeSyncs = new Map<
    string,
    {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly baseline: number;
      readonly effectiveLimit: number;
      readonly retained: number;
      readonly uncertain?: boolean;
    }
  >();
  let shuttingDown = false;

  const isScopeClosing = (directory: string): boolean =>
    shuttingDown || (closingScopes.get(directory) ?? 0) > 0;

  const syncScopeKey = (projectId: string, worktreeId: string): string =>
    `${projectId}\u0000${worktreeId}`;

  async function syncLifetimeWithOwner(entry: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly baseline: number;
    readonly effectiveLimit: number;
    readonly retained: number;
    readonly uncertain?: boolean;
  }): Promise<void> {
    const key = syncScopeKey(entry.projectId, entry.worktreeId);
    if (!pendingLifetimeSyncs.has(key) && pendingLifetimeSyncs.size >= 512) {
      const oldestKey = pendingLifetimeSyncs.keys().next().value;
      if (oldestKey !== undefined) {
        pendingLifetimeSyncs.delete(oldestKey);
      }
    }
    pendingLifetimeSyncs.set(key, entry);
    if (!hostBroker.hasOwner()) return;
    try {
      const response = await hostBroker.request(
        {
          action: 'delegation.lifetime.sync',
          projectId: entry.projectId,
          worktreeId: entry.worktreeId,
          baseline: entry.baseline,
          effectiveLimit: entry.effectiveLimit,
          retained: entry.retained,
          ...(entry.uncertain ? { uncertain: true } : {}),
        },
        { timeoutMs: 5_000 },
      );
      if (response.ok && pendingLifetimeSyncs.get(key) === entry) {
        pendingLifetimeSyncs.delete(key);
      }
    } catch {
      /* Retained in pendingLifetimeSyncs and retried when owner reconnects. */
    }
  }

  function flushPendingLifetimeSyncs(): void {
    for (const entry of Array.from(pendingLifetimeSyncs.values())) {
      void syncLifetimeWithOwner(entry);
    }
  }

  const lifetimeExtender = new DelegationLifetimeExtender({
    delegationDirectory: options.delegationDirectory,
    worktreeExists: options.worktreeExists,
    isScopeClosing,
    ...(options.isRefusedScope
      ? { isRefusedScope: options.isRefusedScope }
      : {}),
    onUncertainWrite: (scope): void => {
      void syncLifetimeWithOwner({
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
        baseline: 0,
        effectiveLimit: 0,
        retained: 0,
        uncertain: true,
      });
    },
    // The committed preference file is authoritative: a delayed policy.update
    // request may carry an older limit than the one the owner settled, so the
    // daemon never caches the request's value.
    readConfiguredLimit: options.readConfiguredLifetimeLimit,
    ...(options.lifetimeCap !== undefined
      ? { measuredCap: options.lifetimeCap }
      : {}),
  });

  const messageController = new DelegationMessageController({
    delegationDirectory: options.delegationDirectory,
    validateScope: options.validateMessageScope,
    isScopeClosing,
    isScopeKeyClosing: (scope): boolean =>
      shuttingDown || (closingScopeKeys.get(scopeKeyOf(scope)) ?? 0) > 0,
    // No owner to reach the live runner: retryable, with no receipt stored,
    // so the desktop delivers the message in process instead.
    refuseWithoutBroker: (): Error | undefined =>
      !options.localRuntime?.message && !hostBroker.hasOwner()
        ? new CanopyOperationError({
            kind: 'unavailable',
            code: 'core.managedDelegation.ownerUnavailable',
            message: 'No desktop owner is connected to deliver the message.',
            retry: { kind: 'same_idempotency_key', delayMs: 500 },
          })
        : undefined,
    // Under daemon-owned delegation_records with no daemon-local message
    // runtime, neither host can deliver to a retained delegate: refuse before
    // writing a pending receipt while keeping completed-receipt replay intact.
    refuseUndeliverable: ():
      | StoredManagedDelegationMessageResult
      | undefined => {
      if (options.localRuntime?.message || ownerMayHoldDelegates())
        return undefined;
      return {
        ok: false,
        code: 'parent_unavailable',
        error:
          'Live managed delegation is unavailable while delegation records are daemon-owned.',
      };
    },
    deliverToLiveBroker: async (
      request,
      signal,
    ): Promise<DelegationMessageDeliveryOutcome> => {
      if (options.localRuntime?.message) {
        const local = await options.localRuntime.message(request, signal);
        if (local !== null) return local;
      }
      if (!hostBroker.hasOwner()) {
        return { kind: 'no_live_broker' };
      }
      try {
        const response = await hostBroker.request(
          {
            action: 'delegation.message',
            projectId: request.projectId,
            worktreeId: request.worktreeId,
            chatId: request.chatId,
            delegationId: request.delegationId,
            operation: request.operation,
            ...(request.message !== undefined
              ? { message: request.message }
              : {}),
            operationId: request.operationId,
            expectedStore: request.expectedStore,
          },
          { signal },
        );
        if (response.outcome.kind === 'legacy_result') {
          try {
            const parsed = normalizeDelegationWireSnapshot(
              WireDelegationSnapshotSchema.parse(
                JSON.parse(response.outcome.snapshotJson),
              ),
            );
            return {
              kind: 'result',
              result: { ok: true, snapshot: parsed },
            };
          } catch {
            return {
              kind: 'result',
              result: {
                ok: false,
                code: 'failed',
                error: "Couldn't send the delegate's message.",
              },
            };
          }
        }
        return response.outcome;
      } catch (error) {
        if (
          error instanceof DelegationHostRequestError &&
          error.reason === 'owner_unavailable'
        ) {
          return { kind: 'no_live_broker' };
        }
        throw error;
      }
    },
  });

  const reusedCoreError = (): CanopyOperationError =>
    invalidCoreArgument('This idempotency key was used with other parameters.');
  const reusedWorkerError = (): CanopyOperationError =>
    invalidWorkerArgument(
      'This idempotency key was used with other parameters.',
    );
  const forget = (error: unknown): boolean =>
    error instanceof CanopyOperationError &&
    error.payload.retry.kind !== 'never';

  const stopOutcomes = new KeyedOutcomes<{ accepted: boolean }>({
    reusedError: reusedCoreError,
    forget,
  });
  const stopAllOutcomes = new KeyedOutcomes<{ stopped: number }>({
    reusedError: reusedCoreError,
    forget,
  });
  const lifetimeOutcomes =
    new KeyedOutcomes<ManagedDelegationLifetimeExtendResult>({
      reusedError: reusedCoreError,
      forget,
    });
  const nativeInterruptOutcomes =
    new KeyedOutcomes<WorkerAgentSubagentInterruptResult>({
      reusedError: reusedWorkerError,
      forget,
    });
  const policyOutcomes = new KeyedOutcomes<ManagedDelegationPolicyUpdateResult>(
    {
      reusedError: reusedCoreError,
      forget,
    },
  );
  const revokeOutcomes = new KeyedOutcomes<ManagedDelegationRevokeResult>({
    reusedError: reusedCoreError,
    forget,
  });
  const scopeCloseOutcomes =
    new KeyedOutcomes<ManagedDelegationScopeCloseResult>({
      reusedError: reusedCoreError,
      forget,
    });

  function coreOwnerErrorToOperationError(
    error: unknown,
  ): CanopyOperationError {
    if (error instanceof CanopyOperationError) return error;
    if (error instanceof DelegationHostRequestError)
      return delegationHostRequestFailure(error, 'core.managedDelegation');
    return new CanopyOperationError({
      kind: 'internal',
      code: 'core.managedDelegation.runtimeError',
      message: 'Delegation control failed.',
      retry: { kind: 'never' },
    });
  }

  /** Stop/stopAll with no connected owner: retry with the same key. */
  function noStopOwnerError(): CanopyOperationError {
    return new CanopyOperationError({
      kind: 'unavailable',
      code: 'core.managedDelegation.ownerUnavailable',
      message: 'No desktop owner is connected to stop the delegation.',
      retry: { kind: 'same_idempotency_key', delayMs: 500 },
    });
  }

  function workerOwnerErrorToOperationError(
    error: unknown,
  ): CanopyOperationError {
    if (error instanceof CanopyOperationError) return error;
    if (error instanceof DelegationHostRequestError)
      return delegationHostRequestFailure(error, 'worker.agent');
    return new CanopyOperationError({
      kind: 'internal',
      code: 'worker.agent.runtimeError',
      message: 'Native subagent interrupt failed.',
      retry: { kind: 'never' },
    });
  }

  const coreModule = defineRuntimeModule({
    name: 'core.managedDelegation',
    plane: 'core',
    services: [
      {
        name: 'core.managedDelegation.host-broker',
        plane: 'core',
        start: (): void => {
          shuttingDown = false;
        },
        stop: {
          4: (): void => {
            shuttingDown = true;
            hostBroker.close();
          },
        },
      },
    ],
    definitions: {
      queries: {},
      instructions: {
        ...CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
        ...CORE_MANAGED_DELEGATION_CONTROL_EXTENSION_INSTRUCTION_DEFINITIONS,
        ...CORE_MANAGED_DELEGATION_HOST_INSTRUCTION_DEFINITIONS,
      },
      streams: {
        ...CORE_MANAGED_DELEGATION_HOST_STREAM_DEFINITIONS,
      },
    },
    handlers: {
      queries: {},
      instructions: {
        'core.managedDelegation.message': async (params, context) => {
          if (params.ifBusy === 'reject') {
            throw canopyCapabilityUnavailableError(
              'A delegate message on this desktop waits for a free slot; it cannot be refused instead.',
            );
          }
          const outcome = await messageController.send(
            {
              projectId: params.scope.workspaceId,
              worktreeId: params.scope.worktreeId,
              chatId: params.chatId,
              delegationId: params.delegationId,
              operation: params.operation,
              ...(params.operation === 'interrupt' ||
              params.message === undefined
                ? {}
                : { message: params.message }),
              operationId: params.operationId,
            },
            context.signal,
          );
          if (!outcome.ok) {
            throw messageFailureToOperationError(outcome);
          }
          const snapshot = outcome.snapshot;
          const runGeneration = snapshot.runGeneration;
          if (
            runGeneration === undefined ||
            !Number.isInteger(runGeneration) ||
            runGeneration < 1
          ) {
            throw new CanopyOperationError({
              kind: 'internal',
              code: 'core.managedDelegation.runtimeError',
              message: 'The delegate reported no run.',
              retry: { kind: 'never' },
            });
          }
          return {
            runGeneration,
            ...(snapshot.phase !== undefined ? { phase: snapshot.phase } : {}),
            snapshot,
          };
        },

        'core.managedDelegation.stop': (params, context) =>
          stopOutcomes.run(context, replayedParams(params), async () => {
            assertValidCoreId(params.scope.workspaceId, 'workspaceId');
            assertValidCoreId(params.scope.worktreeId, 'worktreeId');
            assertValidCoreId(params.chatId, 'chatId');
            assertValidCoreId(params.delegationId, 'delegationId');
            if (options.localRuntime?.stop) {
              const local = await options.localRuntime.stop(
                {
                  projectId: params.scope.workspaceId,
                  worktreeId: params.scope.worktreeId,
                  chatId: params.chatId,
                  delegationId: params.delegationId,
                  ...(params.expectedRunGeneration !== undefined
                    ? { expectedRunGeneration: params.expectedRunGeneration }
                    : {}),
                },
                context.signal,
              );
              if (local !== null) {
                if (local.ok) return { accepted: true };
                throw stopFailureToOperationError(
                  local.error,
                  local.errorCode,
                  local.retryable,
                );
              }
            }
            // No owner yet (or one reconnecting): retryable, never "nothing to stop".
            if (!hostBroker.hasOwner()) throw noStopOwnerError();
            try {
              const response = await hostBroker.request(
                {
                  action: 'delegation.stop',
                  projectId: params.scope.workspaceId,
                  worktreeId: params.scope.worktreeId,
                  chatId: params.chatId,
                  delegationId: params.delegationId,
                  ...(params.expectedRunGeneration !== undefined
                    ? { expectedRunGeneration: params.expectedRunGeneration }
                    : {}),
                },
                {
                  signal: context.signal,
                  requestId: keyedHostRequestId(context, {
                    action: 'delegation.stop',
                    projectId: params.scope.workspaceId,
                    worktreeId: params.scope.worktreeId,
                    chatId: params.chatId,
                    delegationId: params.delegationId,
                    ...(params.expectedRunGeneration !== undefined
                      ? { expectedRunGeneration: params.expectedRunGeneration }
                      : {}),
                  }),
                },
              );
              if (response.result.ok) return { accepted: true };
              throw stopFailureToOperationError(
                response.result.error,
                response.result.errorCode,
                response.result.retryable,
              );
            } catch (error) {
              throw coreOwnerErrorToOperationError(error);
            }
          }),

        'core.managedDelegation.stopAll': (params, context) =>
          stopAllOutcomes.run(context, replayedParams(params), async () => {
            assertValidCoreId(params.scope.workspaceId, 'workspaceId');
            assertValidCoreId(params.scope.worktreeId, 'worktreeId');
            assertValidCoreId(params.chatId, 'chatId');
            const joinKey = `${params.scope.workspaceId}\u0000${params.scope.worktreeId}\u0000${params.chatId}`;
            const running = inFlightStopAll.get(joinKey);
            if (running) return running;

            const started = (async (): Promise<{ stopped: number }> => {
              let localStopped = 0;
              if (options.localRuntime?.stopAll) {
                const local = await options.localRuntime.stopAll(
                  {
                    projectId: params.scope.workspaceId,
                    worktreeId: params.scope.worktreeId,
                    chatId: params.chatId,
                  },
                  new AbortController().signal,
                );
                if (local !== null) {
                  if (!local.ok)
                    throw stopFailureToOperationError(
                      local.error,
                      local.errorCode,
                      local.retryable,
                    );
                  // Final only when the owner can hold none of this chat's
                  // delegates; otherwise its own are stopped below too.
                  if (!ownerMayHoldDelegates())
                    return { stopped: local.stopped };
                  localStopped = local.stopped;
                }
              }
              // No owner yet (or one reconnecting): retryable, never "nothing to stop".
              if (!hostBroker.hasOwner()) throw noStopOwnerError();
              try {
                // Do not bind the shared inFlightStopAll work to the first
                // caller's signal so a disconnecting caller cannot abort a
                // joined stop-all for concurrent callers.
                const response = await hostBroker.request(
                  {
                    action: 'delegation.stopAll',
                    projectId: params.scope.workspaceId,
                    worktreeId: params.scope.worktreeId,
                    chatId: params.chatId,
                  },
                  {
                    requestId: keyedHostRequestId(context, {
                      action: 'delegation.stopAll',
                      projectId: params.scope.workspaceId,
                      worktreeId: params.scope.worktreeId,
                      chatId: params.chatId,
                    }),
                  },
                );
                if (response.result.ok) {
                  return { stopped: localStopped + response.result.stopped };
                }
                throw stopFailureToOperationError(
                  response.result.error,
                  response.result.errorCode,
                  response.result.retryable,
                );
              } catch (error) {
                throw coreOwnerErrorToOperationError(error);
              }
            })().finally(() => {
              if (inFlightStopAll.get(joinKey) === started) {
                inFlightStopAll.delete(joinKey);
              }
            });
            inFlightStopAll.set(joinKey, started);
            return started;
          }),

        'core.managedDelegation.lifetime.extend': (params, context) =>
          lifetimeOutcomes.run(context, replayedParams(params), async () => {
            let result: ManagedDelegationLifetimeExtendResult;
            try {
              result = await lifetimeExtender.extend(
                {
                  projectId: params.scope.workspaceId,
                  worktreeId: params.scope.worktreeId,
                },
                context.signal,
              );
            } catch (error) {
              if (error instanceof DelegationLifetimeCancelledError) {
                throw new CanopyOperationError({
                  kind: 'cancelled',
                  message: error.message,
                  retry: { kind: 'same_idempotency_key' },
                });
              }
              throw error;
            }
            if (result.ok) {
              await syncLifetimeWithOwner({
                projectId: params.scope.workspaceId,
                worktreeId: params.scope.worktreeId,
                baseline: result.baseline,
                effectiveLimit: result.effectiveLimit,
                retained: result.retained,
              });
            }
            return result;
          }),

        'core.managedDelegation.policy.update': (params, context) =>
          policyOutcomes.run(context, replayedParams(params), async () => {
            const update = {
              ...(params.mode !== undefined ? { mode: params.mode } : {}),
              ...(params.maxDepth !== undefined
                ? { maxDepth: params.maxDepth }
                : {}),
              ...(params.maxConcurrent !== undefined
                ? { maxConcurrent: params.maxConcurrent }
                : {}),
              ...(params.lifetimeLimit !== undefined
                ? { lifetimeLimit: params.lifetimeLimit }
                : {}),
            };
            let settled = false;
            if (options.localRuntime?.updatePolicy) {
              await options.localRuntime.updatePolicy(update, context.signal);
              settled = true;
            }
            if (hostBroker.hasOwner()) {
              try {
                const response = await hostBroker.request(
                  {
                    action: 'delegation.policy.update',
                    ...update,
                  },
                  {
                    signal: context.signal,
                    requestId: keyedHostRequestId(context, {
                      action: 'delegation.policy.update',
                      ...update,
                    }),
                  },
                );
                if (!response.ok) {
                  throw new CanopyOperationError({
                    kind: 'internal',
                    code: 'core.managedDelegation.runtimeError',
                    message:
                      response.error ??
                      'Delegation policy update was incomplete.',
                    retry: { kind: 'same_idempotency_key' },
                  });
                }
                settled = true;
                // Report what the owner applied, not the request's values: a
                // delayed request settles against the newest committed policy.
                if (response.applied !== undefined)
                  return { ok: true, ...response.applied };
              } catch (error) {
                throw coreOwnerErrorToOperationError(error);
              }
            } else if (!settled) {
              throw new CanopyOperationError({
                kind: 'unavailable',
                code: 'core.managedDelegation.ownerUnavailable',
                message:
                  'No desktop owner is connected to settle delegation policy update.',
                retry: { kind: 'same_idempotency_key', delayMs: 500 },
              });
            }
            return {
              ok: true,
              ...update,
            };
          }),

        'core.managedDelegation.revoke': (params, context) =>
          revokeOutcomes.run(context, replayedParams(params), async () => {
            let settled = false;
            if (options.localRuntime?.revoke) {
              await options.localRuntime.revoke(
                params.harnessId,
                context.signal,
              );
              settled = true;
            }
            if (hostBroker.hasOwner()) {
              try {
                const response = await hostBroker.request(
                  {
                    action: 'delegation.revoke',
                    ...(params.harnessId !== undefined
                      ? { harnessId: params.harnessId }
                      : {}),
                  },
                  {
                    signal: context.signal,
                    requestId: keyedHostRequestId(context, {
                      action: 'delegation.revoke',
                      ...(params.harnessId !== undefined
                        ? { harnessId: params.harnessId }
                        : {}),
                    }),
                  },
                );
                if (!response.ok) {
                  throw new CanopyOperationError({
                    kind: 'internal',
                    code: 'core.managedDelegation.runtimeError',
                    message:
                      response.error ?? 'Delegation revocation was incomplete.',
                    retry: { kind: 'same_idempotency_key' },
                  });
                }
                settled = true;
              } catch (error) {
                throw coreOwnerErrorToOperationError(error);
              }
            } else if (!settled) {
              throw new CanopyOperationError({
                kind: 'unavailable',
                code: 'core.managedDelegation.ownerUnavailable',
                message:
                  'No desktop owner is connected to settle delegation revocation.',
                retry: { kind: 'same_idempotency_key', delayMs: 500 },
              });
            }
            return { ok: true };
          }),

        'core.managedDelegation.scope.close': (params, context) =>
          scopeCloseOutcomes.run(context, replayedParams(params), async () => {
            assertValidCoreId(params.scope.workspaceId, 'workspaceId');
            assertValidCoreId(params.scope.worktreeId, 'worktreeId');
            if (params.chatId !== undefined) {
              assertValidCoreId(params.chatId, 'chatId');
            }
            const directory = options.delegationDirectory({
              projectId: params.scope.workspaceId,
              worktreeId: params.scope.worktreeId,
            });
            closingScopes.set(
              directory,
              (closingScopes.get(directory) ?? 0) + 1,
            );
            const closingKey = scopeKeyOf({
              projectId: params.scope.workspaceId,
              worktreeId: params.scope.worktreeId,
            });
            closingScopeKeys.set(
              closingKey,
              (closingScopeKeys.get(closingKey) ?? 0) + 1,
            );
            let releaseFence: (() => void) | undefined;
            try {
              // A failed actor teardown stays retryable with the same key.
              releaseFence = await options
                .scopeFence?.(
                  {
                    projectId: params.scope.workspaceId,
                    worktreeId: params.scope.worktreeId,
                  },
                  params.chatId !== undefined,
                )
                .catch((): never => {
                  throw new CanopyOperationError({
                    kind: 'internal',
                    code: 'core.managedDelegation.runtimeError',
                    message: 'Delegation scope cleanup was incomplete.',
                    retry: { kind: 'same_idempotency_key' },
                  });
                });
              // Fence admission first (closingScopes incremented above), then
              // drain any in-flight baseline write and admitted message
              // receipt work before settling teardown so no write can race
              // subsequent worktree-data deletion.
              await lifetimeExtender.drain(directory);
              await messageController.drain({
                projectId: params.scope.workspaceId,
                worktreeId: params.scope.worktreeId,
              });

              let settled = false;
              if (options.localRuntime?.closeScope) {
                await options.localRuntime.closeScope(
                  {
                    projectId: params.scope.workspaceId,
                    worktreeId: params.scope.worktreeId,
                    ...(params.chatId !== undefined
                      ? { chatId: params.chatId }
                      : {}),
                  },
                  context.signal,
                );
                settled = true;
              }
              if (hostBroker.hasOwner()) {
                try {
                  const response = await hostBroker.request(
                    {
                      action: 'delegation.scope.close',
                      projectId: params.scope.workspaceId,
                      worktreeId: params.scope.worktreeId,
                      ...(params.chatId !== undefined
                        ? { chatId: params.chatId }
                        : {}),
                    },
                    {
                      signal: context.signal,
                      requestId: keyedHostRequestId(context, {
                        action: 'delegation.scope.close',
                        projectId: params.scope.workspaceId,
                        worktreeId: params.scope.worktreeId,
                        ...(params.chatId !== undefined
                          ? { chatId: params.chatId }
                          : {}),
                      }),
                    },
                  );
                  if (!response.ok) {
                    throw new CanopyOperationError({
                      kind: 'internal',
                      code: 'core.managedDelegation.runtimeError',
                      message:
                        response.error ??
                        'Delegation scope cleanup was incomplete.',
                      retry: { kind: 'same_idempotency_key' },
                    });
                  }
                  settled = true;
                } catch (error) {
                  throw coreOwnerErrorToOperationError(error);
                }
              } else if (!settled) {
                throw new CanopyOperationError({
                  kind: 'unavailable',
                  code: 'core.managedDelegation.ownerUnavailable',
                  message:
                    'No desktop owner is connected to settle delegation scope cleanup.',
                  retry: { kind: 'same_idempotency_key', delayMs: 500 },
                });
              }
              return { ok: true };
            } finally {
              releaseFence?.();
              const nextKey = (closingScopeKeys.get(closingKey) ?? 1) - 1;
              if (nextKey <= 0) closingScopeKeys.delete(closingKey);
              else closingScopeKeys.set(closingKey, nextKey);
              const next = (closingScopes.get(directory) ?? 1) - 1;
              if (next <= 0) {
                closingScopes.delete(directory);
              } else {
                closingScopes.set(directory, next);
              }
            }
          }),

        'core.managedDelegation.spawn': agentTurnOnly('A spawn'),
        'core.managedDelegation.steering.request':
          agentTurnOnly('A steering request'),
        'core.managedDelegation.workspace.manage': agentTurnOnly(
          'An apply or discard',
        ),

        'core.managedDelegation.hostRequest.respond': (params) => ({
          settled: hostBroker.respond(params.requestId, params.response),
        }),
      },
      streams: {
        'core.managedDelegation.hostRequests': (
          _params,
          context,
          sink,
        ): Promise<() => void> => {
          let ended = false;
          let detach = (): void => undefined;
          const finish = (reason: 'completed' | 'cancelled'): void => {
            if (ended) return;
            ended = true;
            context.signal.removeEventListener('abort', onAbort);
            detach();
            sink.end(reason);
          };
          const onAbort = (): void => finish('cancelled');
          const attached = hostBroker.attachOwner(
            (item) => {
              if (ended) return;
              if (sink.emit(item) === null) {
                finish('cancelled');
              }
            },
            () => finish('completed'),
          );
          detach = attached.detach;
          context.signal.addEventListener('abort', onAbort, { once: true });
          if (context.signal.aborted) {
            finish('cancelled');
          } else if (pendingLifetimeSyncs.size > 0) {
            queueMicrotask(flushPendingLifetimeSyncs);
          }
          return Promise.resolve(() => {
            context.signal.removeEventListener('abort', onAbort);
            if (!ended) {
              ended = true;
              detach();
            }
          });
        },
      },
    },
  });

  const workerSubagentControlModule = defineRuntimeModule({
    name: 'worker.agent.subagentControl',
    plane: 'worker',
    definitions: {
      queries: {},
      instructions: WORKER_AGENT_SUBAGENT_CONTROL_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'worker.agent.subagent.interrupt': (params, context) =>
          nativeInterruptOutcomes.run(
            context,
            replayedParams(params),
            async () => {
              assertValidWorkerId(params.scope.workspaceId, 'workspaceId');
              assertValidWorkerId(params.scope.worktreeId, 'worktreeId');
              assertValidWorkerId(params.chatId, 'chatId');
              assertValidWorkerAnchorId(params.subagentId, 'subagentId');
              if (options.localRuntime?.interruptNativeSubagent) {
                const local =
                  await options.localRuntime.interruptNativeSubagent(
                    {
                      projectId: params.scope.workspaceId,
                      worktreeId: params.scope.worktreeId,
                      chatId: params.chatId,
                      subagentKind: params.subagentKind,
                      subagentId: params.subagentId,
                    },
                    context.signal,
                  );
                if (local !== null) return local;
              }
              if (!hostBroker.hasOwner())
                throw workerOwnerErrorToOperationError(
                  new DelegationHostRequestError(
                    'owner_unavailable',
                    'No desktop owner is connected to interrupt the subagent.',
                  ),
                );
              try {
                const response = await hostBroker.request(
                  {
                    action: 'delegation.nativeSubagent.interrupt',
                    projectId: params.scope.workspaceId,
                    worktreeId: params.scope.worktreeId,
                    chatId: params.chatId,
                    subagentKind: params.subagentKind,
                    subagentId: params.subagentId,
                  },
                  {
                    signal: context.signal,
                    requestId: keyedHostRequestId(context, {
                      action: 'delegation.nativeSubagent.interrupt',
                      projectId: params.scope.workspaceId,
                      worktreeId: params.scope.worktreeId,
                      chatId: params.chatId,
                      subagentKind: params.subagentKind,
                      subagentId: params.subagentId,
                    }),
                  },
                );
                return response.result;
              } catch (error) {
                throw workerOwnerErrorToOperationError(error);
              }
            },
          ),
      },
      streams: {},
    },
  });

  return { coreModule, workerSubagentControlModule };
}
