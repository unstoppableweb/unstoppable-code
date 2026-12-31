import 'server-only';
import { randomUUID } from 'node:crypto';
import {
  LEDGER_LIMITS,
  LedgerEntriesSearchParamsSchema,
  LedgerEntryAddParamsSchema,
  LedgerEntryGetParamsSchema,
  LedgerEntryUpdateParamsSchema,
  LedgerOwnersListParamsSchema,
  canopyJsonValueSchemaWithin,
  WORKER_PIPELINE_OWNER_LEDGER_JSON_MAX_BYTES,
  type CanopyJsonValue,
  type LedgerErrorDetails,
  type LedgerGlobalOwner,
  type WorkerPipelineHostRequest,
  type WorkerPipelineHostResult,
  type WorkerPipelineOwnerLedgerOperation,
  type WorkerPipelineOwnerRequest,
} from '@canopy/protocol/canopy-core';
import {
  getCloudLedgerEntry,
  listCloudLedgerOwners,
  searchCloudLedgerEntries,
} from '@/lib/ledger/cloud-reads';
import {
  CloudLedgerError,
  addCloudLedgerEntry,
  bindCloudLedger,
  registerCloudLedgerActor,
  updateCloudLedgerEntry,
  type CloudLedgerAccount,
  type CloudLedgerAttempt,
  type CloudLedgerScope,
} from '@/lib/ledger/cloud-writer';
import type { CloudOwnerAnswers } from './cloud-run-plans';

export interface CloudRunLedgerWriter {
  bind(
    account: CloudLedgerAccount,
    owner: LedgerGlobalOwner,
  ): Promise<CloudLedgerScope | null>;
  registerAgent(
    ledger: CloudLedgerScope,
    agent: { readonly originKey: string; readonly displayName: string },
  ): Promise<CloudLedgerAttempt['actor']>;
  operate(
    attempt: CloudLedgerAttempt,
    operation: WorkerPipelineOwnerLedgerOperation,
    params: unknown,
  ): Promise<unknown>;
}

export async function operateCloudLedger(
  attempt: CloudLedgerAttempt,
  operation: WorkerPipelineOwnerLedgerOperation,
  params: unknown,
): Promise<unknown> {
  const parsed = <Output>(schema: {
    safeParse(
      value: unknown,
    ): { success: true; data: Output } | { success: false };
  }): Output => {
    const result = schema.safeParse(params);
    if (!result.success)
      throw new CloudLedgerError({ reason: 'INVALID_INPUT', field: 'params' });
    return result.data;
  };
  switch (operation) {
    case 'core.ledger.entries.search':
      return searchCloudLedgerEntries(
        attempt,
        parsed(LedgerEntriesSearchParamsSchema),
      );
    case 'core.ledger.entry.get':
      return getCloudLedgerEntry(attempt, parsed(LedgerEntryGetParamsSchema));
    case 'core.ledger.owners.list':
      return listCloudLedgerOwners(
        attempt,
        parsed(LedgerOwnersListParamsSchema),
      );
    case 'core.ledger.entry.add':
      return addCloudLedgerEntry(attempt, parsed(LedgerEntryAddParamsSchema));
    case 'core.ledger.entry.update':
      return updateCloudLedgerEntry(
        attempt,
        parsed(LedgerEntryUpdateParamsSchema),
      );
  }
}

const resultJson = canopyJsonValueSchemaWithin(
  WORKER_PIPELINE_OWNER_LEDGER_JSON_MAX_BYTES,
);

const CLOUD_LEDGER_WRITER: CloudRunLedgerWriter = {
  bind: (account, owner) => bindCloudLedger(account, owner),
  registerAgent: (ledger, agent) =>
    registerCloudLedgerActor(ledger, { kind: 'pipeline_agent', ...agent }),
  operate: operateCloudLedger,
};

function globalOwnerOf(
  owner: WorkerPipelineHostRequest['owner'],
): LedgerGlobalOwner | null {
  if (owner === null) return null;
  if (owner === 'personal') return { kind: 'personal' };
  return owner.startsWith('org:')
    ? { kind: 'organization', organizationId: owner.slice('org:'.length) }
    : null;
}

type LedgerOpen = Extract<
  WorkerPipelineOwnerRequest,
  { action: 'owner.ledger.open' }
>;

function agentDisplayName(open: LedgerOpen): string {
  const name = open.pipelineName?.trim()
    ? `${open.stepName} · ${open.pipelineName.trim()}`
    : open.stepName;
  return open.attempt > 1 ? `${name} (attempt ${String(open.attempt)})` : name;
}

function bounded(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed.length === 0 || trimmed.includes('\0'))
    return null;
  return Array.from(trimmed)
    .slice(0, LEDGER_LIMITS.settingMaxCodePoints)
    .join('');
}

function refused(error: LedgerErrorDetails): WorkerPipelineHostResult {
  return {
    status: 'owner',
    value: { kind: 'ledger.operation', outcome: { kind: 'refused', error } },
  };
}

function noAttempt(): WorkerPipelineHostResult {
  return {
    status: 'owner',
    value: { kind: 'ledger.open', attempt: null },
  };
}

export interface CloudRunLedger {
  readonly answers: CloudOwnerAnswers;
  attempt(attemptKey: string): CloudLedgerAttempt | undefined;
}

export function cloudRunLedgerAnswers(
  run: {
    readonly executionId: string;
    readonly account: CloudLedgerAccount | null;
    readonly secretValues: readonly string[];
    readonly owner?: WorkerPipelineHostRequest['owner'];
    readonly childOf?: (executionId: string) => Promise<boolean>;
  },
  writer: CloudRunLedgerWriter = CLOUD_LEDGER_WRITER,
): CloudRunLedger {
  const attempts = new Map<string, CloudLedgerAttempt>();
  let ledger: Promise<CloudLedgerScope | null> | null = null;

  const open = async (
    request: WorkerPipelineHostRequest,
  ): Promise<WorkerPipelineHostResult> => {
    const action = request.request;
    if (action.action !== 'owner.ledger.open') return noAttempt();
    const owner = globalOwnerOf(
      run.owner === undefined ? request.owner : run.owner,
    );
    if (run.account === null || owner === null) return noAttempt();
    const account = run.account;
    const requested = (
      request.childExecutionId ?? request.executionId
    ).toLowerCase();
    const executionId =
      requested === run.executionId.toLowerCase()
        ? run.executionId
        : (await run.childOf?.(requested).catch(() => false)) === true
          ? requested
          : null;
    if (executionId === null) return noAttempt();
    try {
      ledger ??= writer.bind(account, owner);
      const scope = await ledger;
      if (scope === null) return noAttempt();
      const agentSessionId = action.resumedAgentSessionId ?? randomUUID();
      const actor = await writer.registerAgent(scope, {
        originKey: `pipeline_agent:${executionId.toLowerCase()}:${agentSessionId}`,
        displayName: agentDisplayName(action),
      });
      const attemptKey = randomUUID();
      attempts.set(attemptKey, {
        attemptKey,
        ledger: scope,
        actor,
        authorDetails: {
          harness: action.harness,
          model: bounded(action.model),
          thinkingEffort: bounded(action.thinkingEffort),
          mode: bounded(action.permissionPreset),
          pipelineExecutionId: executionId,
          settingsRevision: null,
          unavailableReason: null,
        },
        origin: {
          kind: 'pipeline_agent',
          ledgerId: scope.scope.ledgerId,
          executionId,
          physicalJobId: action.physicalJobId,
          logicalJobId: action.logicalJobId,
          stepId: action.stepId,
          attempt: Math.max(1, action.attempt),
          iteration: action.iteration,
          agentSessionId,
          ...(action.predecessorAgentSessionId === undefined
            ? {}
            : { predecessorAgentSessionId: action.predecessorAgentSessionId }),
          ...(action.checkpointId === undefined
            ? {}
            : { checkpointId: action.checkpointId }),
        },
        secretValues: run.secretValues,
      });
      return {
        status: 'owner',
        value: {
          kind: 'ledger.open',
          attempt: { attemptKey, agentSessionId, instructions: '' },
        },
      };
    } catch {
      ledger = null;
      return noAttempt();
    }
  };

  const close = (
    request: WorkerPipelineHostRequest,
  ): Promise<WorkerPipelineHostResult> => {
    const action = request.request;
    if (action.action === 'owner.ledger.close')
      attempts.delete(action.attemptKey);
    return Promise.resolve({
      status: 'owner',
      value: { kind: 'ledger.close' },
    });
  };

  const operation = async (
    request: WorkerPipelineHostRequest,
  ): Promise<WorkerPipelineHostResult> => {
    const action = request.request;
    if (action.action !== 'owner.ledger.operation')
      return refused({ reason: 'INVALID_INPUT' });
    const attempt = attempts.get(action.attemptKey);
    if (attempt === undefined) return refused({ reason: 'WRITER_UNAVAILABLE' });
    try {
      const result = resultJson.safeParse(
        await writer.operate(attempt, action.operation, action.params),
      );
      if (!result.success) return refused({ reason: 'STORAGE_UNAVAILABLE' });
      const value: CanopyJsonValue = result.data;
      return {
        status: 'owner',
        value: {
          kind: 'ledger.operation',
          outcome: { kind: 'result', result: value },
        },
      };
    } catch (error) {
      if (error instanceof CloudLedgerError) return refused(error.details);
      return {
        status: 'failure',
        failureReason: null,
        message: 'The cloud could not reach the Feed.',
        outputs: {},
      };
    }
  };

  return {
    answers: {
      'owner.ledger.open': open,
      'owner.ledger.close': close,
      'owner.ledger.operation': operation,
    },
    attempt: (attemptKey) => attempts.get(attemptKey),
  };
}
