import { createHash, randomUUID } from 'node:crypto';

import {
  CanopyJsonValueSchema,
  DELEGATION_SECRETS_MAX,
  DelegationSecretFingerprintSchema,
  IN_PROCESS_LEASE_TERMS,
  IN_PROCESS_WORKER_TARGET,
  WorkerAgentHelperRunResultSchema,
  WorkerAgentSignInRunResultSchema,
  WorkerAgentSubagentRunResultSchema,
  WorkerAgentTurnRunResultSchema,
  safeParseCanopySchema,
  type CanopyErrorKind,
  type CanopyErrorPayload,
  type CanopyJsonValue,
  type DelegationLeaseRecord,
  type DelegationRecord,
  type DelegationResolution,
  type DelegationSecretFingerprint,
  type OperationRecord,
  type OperationTerminalStatus,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';

import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
  canopyInternalError,
  canopyInvalidArgumentError,
  stripEphemeralErrorDetails,
} from '../../runtime/errors';
import type { LocalWorkerTransport } from '../../runtime/local-worker-transport';
import type { WorkerExecutorReceipt } from '../../runtime/worker-executor-receipts';
import { OperationLedgerRefusedError } from './ledger/errors';
import type { OperationAcceptResult } from './ledger/ledger';
import type { OperationServicePort } from './service';

const CANCELLED_RESULT_SCHEMAS: Readonly<
  Record<
    string,
    {
      safeParse(value: unknown): {
        success: boolean;
        data?: { status: string };
      };
    }
  >
> = {
  'worker.agent.helper.run': WorkerAgentHelperRunResultSchema,
  'worker.agent.turn.run': WorkerAgentTurnRunResultSchema,
  'worker.agent.subagent.run': WorkerAgentSubagentRunResultSchema,
  'worker.agent.signIn.run': WorkerAgentSignInRunResultSchema,
};

function reportsCancelled(operation: string, value: unknown): boolean {
  if (
    !Object.prototype.hasOwnProperty.call(CANCELLED_RESULT_SCHEMAS, operation)
  )
    return false;
  const result = CANCELLED_RESULT_SCHEMAS[operation]?.safeParse(value);
  return result?.success === true && result.data?.status === 'cancelled';
}

function keepsCancelledResult(operation: string): boolean {
  return Object.prototype.hasOwnProperty.call(
    CANCELLED_RESULT_SCHEMAS,
    operation,
  );
}

export interface LocalWorkerDispatchRequest {
  parentOperationId: string;
  operation: string;
  params: unknown;
  idempotencyKey: string;
  secrets?: readonly DelegationSecretFingerprint[];
}

export interface LocalWorkerDispatchResult {
  operation: OperationRecord;
  delegation: DelegationRecord;
  result: unknown;
  replayed: boolean;
}

const UNKNOWN_REPLY_KINDS: ReadonlySet<CanopyErrorKind> =
  new Set<CanopyErrorKind>(['unavailable', 'deadline_exceeded', 'cancelled']);

const OUTCOME_UNKNOWN: CanopyErrorPayload = {
  kind: 'unavailable',
  code: 'core.delegation.outcomeUnknown',
  message:
    'The local worker did not answer, and this operation takes no idempotency key, so its outcome is unknown. It was not sent again.',
  retry: { kind: 'never' },
};

const NOT_STARTED: CanopyErrorPayload = {
  kind: 'unavailable',
  code: 'core.delegation.notStarted',
  message:
    'The local worker never received this work. Another attempt needs a new idempotency key.',
  retry: { kind: 'never' },
};

function digest(value: unknown): string {
  return `sha256:${createHash('sha256')
    .update(stableStringify(value) ?? 'null')
    .digest('hex')}`;
}

function errorPayload(error: unknown): CanopyErrorPayload {
  return error instanceof CanopyOperationError
    ? stripEphemeralErrorDetails(error.payload)
    : canopyInternalError().payload;
}

export class LocalWorkerExecution {
  private readonly inFlight = new Map<string, AbortController>();
  private readonly running = new Map<
    string,
    Promise<LocalWorkerDispatchResult>
  >();

  constructor(
    private readonly options: {
      operations: OperationServicePort;
      transport: LocalWorkerTransport;
      recordedKinds?: Readonly<Record<string, string>>;
    },
  ) {
    const kinds = Object.keys(options.transport.instructions).map((name) =>
      this.recordedKind(name),
    );
    if (kinds.length > 0)
      options.operations.registerDomain({
        domain: 'core.delegation',
        kinds,
        restartClass: 'lost',
        cancel: (operation) => this.cancel(operation),
      });
  }

  get operations(): readonly string[] {
    return Object.keys(this.options.transport.instructions);
  }

  private recordedKind(operation: string): string {
    const recorded = this.options.recordedKinds;
    return recorded !== undefined &&
      Object.prototype.hasOwnProperty.call(recorded, operation)
      ? (recorded[operation] ?? operation)
      : operation;
  }

  async dispatch(
    request: LocalWorkerDispatchRequest,
  ): Promise<LocalWorkerDispatchResult> {
    const { instructions } = this.options.transport;
    const definition = Object.prototype.hasOwnProperty.call(
      instructions,
      request.operation,
    )
      ? instructions[request.operation]
      : undefined;
    if (!definition)
      throw canopyCapabilityUnavailableError(
        'The local worker does not run this operation.',
      );
    const parsed = safeParseCanopySchema(definition.params, request.params);
    if (!parsed.success)
      throw canopyInvalidArgumentError('Invalid operation parameters.');
    const secrets = request.secrets ?? [];
    if (
      secrets.length > DELEGATION_SECRETS_MAX ||
      !secrets.every(
        (secret) => DelegationSecretFingerprintSchema.safeParse(secret).success,
      )
    )
      throw canopyInvalidArgumentError(
        'Execution secrets are recorded by fingerprint only.',
      );
    const lease = await this.placement();
    const parent = await this.options.operations.get(request.parentOperationId);
    if (!parent)
      throw new OperationLedgerRefusedError(
        'unknown-parent',
        'The parent operation does not exist.',
        { parentOperationId: request.parentOperationId },
      );
    const delegationId = randomUUID();
    const keyed = definition.idempotency === 'keyed';
    const controller = new AbortController();
    this.inFlight.set(delegationId, controller);
    try {
      const admitted = await this.options.operations.acceptDispatch(
        {
          kind: this.recordedKind(request.operation),
          status: 'queued',
          receipt: {
            caller: `core.delegation:${parent.operationId}`,
            idempotencyKey: request.idempotencyKey,
            fingerprint: digest({
              params: parsed.data,
              secrets,
            }),
          },
          origin: { kind: 'delegation', sourceId: parent.operationId },
          owner: parent.owner,
          scope: { ...parent.scope, targetId: lease.targetId },
          parentOperationId: parent.operationId,
          authorityId: parent.authorityId,
          runtimeDelegationId: delegationId,
        },
        {
          delegationId,
          targetId: lease.targetId,
          leaseId: lease.leaseId,
          operation: {
            name: request.operation,
            version: definition.version,
            idempotency: definition.idempotency,
          },
          idempotencyKey: request.idempotencyKey,
          executorKey: keyed ? delegationId : null,
          activation: {
            delivery: 'inline-parameters',
            digest: digest({
              operation: request.operation,
              version: definition.version,
              params: parsed.data,
            }),
          },
          secrets: [...secrets],
        },
      );
      if (admitted.result.status !== 'accepted') {
        this.inFlight.delete(delegationId);
        return await this.replay(admitted.result, admitted.delegation);
      }
      const running = this.run(admitted.delegation, request.params, controller);
      this.running.set(delegationId, running);
      return await running;
    } finally {
      this.inFlight.delete(delegationId);
      this.running.delete(delegationId);
    }
  }

  async getDelegation(delegationId: string): Promise<DelegationRecord | null> {
    await this.placement();
    return this.options.operations.getDelegation(delegationId);
  }

  async listDelegations(
    parentOperationId: string,
  ): Promise<DelegationRecord[]> {
    await this.placement();
    return this.options.operations.listDelegations(parentOperationId);
  }

  async lease(): Promise<DelegationLeaseRecord> {
    return this.placement();
  }

  private placement(): Promise<DelegationLeaseRecord> {
    return this.options.operations.placeInProcessWorker(
      IN_PROCESS_WORKER_TARGET,
      IN_PROCESS_LEASE_TERMS,
    );
  }

  private async run(
    prepared: DelegationRecord,
    params: unknown,
    controller: AbortController,
  ): Promise<LocalWorkerDispatchResult> {
    const { transport } = this.options;
    const name = prepared.operation.name;
    if (controller.signal.aborted)
      return this.settle(prepared.delegationId, {
        status: 'cancelled',
        resolution: 'not-started',
      });
    const { delegation } = await this.options.operations.markDispatched(
      prepared.delegationId,
    );
    let value: unknown;
    try {
      value = await transport.instruction(name, params, {
        metadata:
          delegation.executorKey === null
            ? {}
            : { idempotencyKey: delegation.executorKey },
        signal: controller.signal,
      });
    } catch (error) {
      const payload = errorPayload(error);
      if (!controller.signal.aborted && !UNKNOWN_REPLY_KINDS.has(payload.kind))
        return this.settleReplied(delegation, {
          status: 'failed',
          error: payload,
          resolution: 'reply',
        });
      return this.resolveUnknown(delegation, controller.signal.aborted);
    }
    return this.settleReplied(
      delegation,
      { status: 'completed', ...this.outcome(value), resolution: 'reply' },
      value,
    );
  }

  private async resolveUnknown(
    delegation: DelegationRecord,
    cancelRequested: boolean,
  ): Promise<LocalWorkerDispatchResult> {
    const { executorKey } = delegation;
    if (executorKey === null)
      return this.settle(delegation.delegationId, {
        status: 'failed',
        error: OUTCOME_UNKNOWN,
        resolution: 'unqueryable',
      });
    await this.options.operations.markDelegation(
      delegation.delegationId,
      'reconciling',
    );
    let receipt: WorkerExecutorReceipt | null;
    try {
      receipt = await this.options.transport.receipt(
        delegation.operation.name,
        executorKey,
      );
    } catch {
      const unreachable = await this.options.operations.markDelegation(
        delegation.delegationId,
        'unreachable',
      );
      const operation = await this.options.operations.get(
        delegation.childOperationId,
      );
      if (!operation)
        throw new OperationLedgerRefusedError(
          'not-found',
          'This operation does not exist.',
          { operationId: delegation.childOperationId },
        );
      return {
        operation,
        delegation: unreachable,
        result: undefined,
        replayed: false,
      };
    }
    if (receipt === null)
      return this.settleReplied(delegation, {
        ...(cancelRequested
          ? { status: 'cancelled' }
          : { status: 'failed', error: NOT_STARTED }),
        resolution: 'not-started',
      });
    if (receipt.state === 'completed')
      return this.settleReplied(
        delegation,
        {
          status: 'completed',
          ...this.outcome(receipt.result),
          resolution: 'executor-receipt',
        },
        receipt.result,
      );
    if (receipt.state === 'failed')
      return this.settleReplied(delegation, {
        ...(cancelRequested && receipt.error.kind === 'cancelled'
          ? { status: 'cancelled' }
          : { status: 'failed', error: receipt.error }),
        resolution: 'executor-receipt',
      });
    return this.settleReplied(delegation, {
      status: 'failed',
      error: OUTCOME_UNKNOWN,
      resolution: 'unqueryable',
    });
  }

  private outcome(value: unknown): { outcome?: CanopyJsonValue } {
    const parsed = CanopyJsonValueSchema.safeParse(value);
    return parsed.success ? { outcome: parsed.data } : {};
  }

  private async settleReplied(
    delegation: DelegationRecord,
    settlement: Settlement,
    value?: unknown,
  ): Promise<LocalWorkerDispatchResult> {
    if (
      settlement.status === 'completed' &&
      reportsCancelled(delegation.operation.name, value)
    )
      settlement = { ...settlement, status: 'cancelled' };
    const settled = await this.settle(
      delegation.delegationId,
      settlement,
      value,
    );
    if (delegation.executorKey !== null)
      this.options.transport.releaseReceipt(
        delegation.operation.name,
        delegation.executorKey,
      );
    return settled;
  }

  private async settle(
    delegationId: string,
    settlement: Settlement,
    value?: unknown,
  ): Promise<LocalWorkerDispatchResult> {
    const persistedSettlement: Settlement =
      settlement.error !== undefined
        ? { ...settlement, error: stripEphemeralErrorDetails(settlement.error) }
        : settlement;
    const settled = await this.options.operations.settleDispatch(
      delegationId,
      persistedSettlement,
    );
    const { operation } = settled.change;
    const { delegation } = settled;
    return {
      operation,
      delegation,
      result:
        operation.status === 'completed' ||
        (keepsCancelledResult(delegation.operation.name) &&
          operation.status === 'cancelled')
          ? value
          : undefined,
      replayed: false,
    };
  }

  private async replay(
    result: Exclude<OperationAcceptResult, { status: 'accepted' }>,
    delegation: DelegationRecord,
  ): Promise<LocalWorkerDispatchResult> {
    const running =
      result.status === 'in-progress'
        ? this.running.get(delegation.delegationId)
        : undefined;
    if (running) return { ...(await running), replayed: true };
    const { operation } = result;
    return {
      operation,
      delegation,
      result:
        operation.status === 'completed' ||
        (keepsCancelledResult(delegation.operation.name) &&
          operation.status === 'cancelled')
          ? operation.outcome
          : undefined,
      replayed: true,
    };
  }

  private async cancel(
    operation: OperationRecord,
  ): Promise<'cancelled' | 'requested'> {
    const delegationId = operation.runtimeDelegationId;
    const controller =
      delegationId === null ? undefined : this.inFlight.get(delegationId);
    if (controller) {
      controller.abort();
      return 'requested';
    }
    if (delegationId !== null) {
      const delegation = await this.getDelegation(delegationId);
      if (delegation && delegation.settledAt === null)
        await this.settle(delegationId, {
          status: 'cancelled',
          resolution:
            delegation.state === 'prepared' ? 'not-started' : 'unqueryable',
        });
    }
    return 'cancelled';
  }
}

interface Settlement {
  status: OperationTerminalStatus;
  outcome?: CanopyJsonValue;
  error?: CanopyErrorPayload;
  resolution: DelegationResolution;
}
