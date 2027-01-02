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
import type {
  CanopyDispatcherInstructionParams,
  CanopyDispatcherInstructionResult,
} from '../../../runtime/types';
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

function keyedHostRequestId(
  context: CanopyHandlerContext,
  payload: Readonly<Record<string, unknown>>,
): string | undefined {
  const key = context.metadata.idempotencyKey;
  if (key === undefined) return undefined;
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

export type CoreDelegationTurnSpawn = (
  params: CanopyDispatcherInstructionParams<
    typeof CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
    'core.managedDelegation.spawn'
  >,
  context: CanopyHandlerContext,
) => Promise<CanopyDispatcherInstructionResult<
  typeof CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
  'core.managedDelegation.spawn'
> | null>;

export interface CoreDelegationControlModuleOptions {
  readonly turnSpawn?: CoreDelegationTurnSpawn;
  readonly hostPorts?: DelegationHostPorts;
  readonly delegationDirectory: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => string;
  readonly isRefusedScope?: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => boolean;
  readonly worktreeExists: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => Promise<boolean>;
  readonly validateMessageScope: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => Promise<boolean>;
  readonly readConfiguredLifetimeLimit: () => Promise<
    | { readonly readable: true; readonly value: unknown }
    | { readonly readable: false }
  >;
  readonly localRuntime?: CoreDelegationLocalRuntime;
  readonly lifetimeCap?: number;
  readonly hostRequestTimeoutMs?: number;
  readonly scopeFence?: DelegationScopeFence;
  readonly ownership?: readonly StorageOwnershipRow[];
}

type DelegationScopeFence = (
  scope: { readonly projectId: string; readonly worktreeId: string },
  chat: boolean,
) => Promise<() => void>;

export interface CoreDelegationControlModules {
  readonly coreModule: RuntimeModule;
  readonly workerSubagentControlModule: RuntimeModule;
}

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

export function createCoreDelegationControlModules(
  options: CoreDelegationControlModuleOptions,
): CoreDelegationControlModules {
  if (options.hostPorts) {
    try {
      installDelegationHostPorts(options.hostPorts);
    } catch (error) {
      if (!(error instanceof DelegationHostPortsConflictError)) throw error;
    }
  }
  const hostBroker = new DelegationControlHostBroker(
    options.hostRequestTimeoutMs !== undefined
      ? { timeoutMs: options.hostRequestTimeoutMs }
      : undefined,
  );
  const closingScopes = new Map<string, number>();
  const closingScopeKeys = new Map<string, number>();
  const scopeKeyOf = (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }): string => `${scope.projectId}\u0000${scope.worktreeId}`;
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
    } catch {}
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
    refuseWithoutBroker: (): Error | undefined =>
      !options.localRuntime?.message && !hostBroker.hasOwner()
        ? new CanopyOperationError({
            kind: 'unavailable',
            code: 'core.managedDelegation.ownerUnavailable',
            message: 'No desktop owner is connected to deliver the message.',
            retry: { kind: 'same_idempotency_key', delayMs: 500 },
          })
        : undefined,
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
                  if (!ownerMayHoldDelegates())
                    return { stopped: local.stopped };
                  localStopped = local.stopped;
                }
              }
              if (!hostBroker.hasOwner()) throw noStopOwnerError();
              try {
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

        'core.managedDelegation.spawn': async (params, context) =>
          (await options.turnSpawn?.(params, context)) ??
          agentTurnOnly('A spawn')(),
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
