// ---------------------------------------------------------------------------
// The Feed for cloud runs: `owner.ledger.open` and `close` (CAN-6422, CP-75).
//
// A cloud run's model step asks its owner, the web core, to open a Ledger
// attempt before its agent starts, as desktop's Electron main answers it
// (`pipeline-owner-requests.ts`). The web core binds the run owner's cloud
// Ledger for the run's person through the cloud writer
// (`@/lib/ledger/cloud-writer`) and registers the attempt's agent there. The
// tools themselves run in the runner (part 3c), which calls the Ledger
// operations back for an open attempt; this module keeps the open attempts
// the run's writes are made as.
//
// - A global run records in its owner's global Ledger. Every cloud run is
//   global today; a worktree run (M3) will bind its task's scope instead.
// - No attempt: a run without a person, an owner that can't be parsed
//   (`malformed_owner`), or an account whose organizations prohibit sharing
//   summaries. The step then runs without Feed tools.
// - The attempt's Feed prompt block is the runner's: it depends on the tool
//   names its harness advertises, which the shared tools runtime builds, so
//   the answer's `instructions` is empty.
// - Attempts live with the run's answers, in memory. A relay reattachment
//   loses them: their writes fail closed, and new attempts open as usual.
// ---------------------------------------------------------------------------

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

/** The cloud writer and reads, as the run's answers use them; tests substitute their own. */
export interface CloudRunLedgerWriter {
  bind(
    account: CloudLedgerAccount,
    owner: LedgerGlobalOwner,
  ): Promise<CloudLedgerScope | null>;
  registerAgent(
    ledger: CloudLedgerScope,
    agent: { readonly originKey: string; readonly displayName: string },
  ): Promise<CloudLedgerAttempt['actor']>;
  /** Runs one Ledger operation as the attempt; throws `CloudLedgerError` to refuse. */
  operate(
    attempt: CloudLedgerAttempt,
    operation: WorkerPipelineOwnerLedgerOperation,
    params: unknown,
  ): Promise<unknown>;
}

/**
 * Each operation's params, parsed with its own schema, then run: the one
 * dispatch of `core.ledger.*` for a bound cloud Ledger caller, a run's
 * attempt here and a cloud chat's Feed tools (CAN-6313).
 */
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

/** A run owner as the host request names it, or null for one that can't be parsed. */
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

/**
 * The agent's name in the Feed, as desktop names a pipeline step's agent;
 * the writer normalizes it before registering.
 */
function agentDisplayName(open: LedgerOpen): string {
  const name = open.pipelineName?.trim()
    ? `${open.stepName} · ${open.pipelineName.trim()}`
    : open.stepName;
  return open.attempt > 1 ? `${name} (attempt ${String(open.attempt)})` : name;
}

/**
 * A setting as desktop records it: trimmed, then cut to the setting limit.
 * A value the mirror can't store (NUL) is left out.
 */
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

/** One run's Ledger answers and the attempts they keep open. */
export interface CloudRunLedger {
  readonly answers: CloudOwnerAnswers;
  /** An open attempt of this run, for its Ledger operations (part 3c). */
  attempt(attemptKey: string): CloudLedgerAttempt | undefined;
}

/**
 * The web core's answers to one run's `owner.ledger.open` and `close`. Use
 * one per run attachment. Never throws: a writer failure answers no attempt,
 * and the step goes on without Feed tools.
 */
export function cloudRunLedgerAnswers(
  run: {
    readonly executionId: string;
    /** The run's person, whose account the Ledger belongs to. */
    readonly account: CloudLedgerAccount | null;
    /** Exact values masked out of every entry: the run's hosted secrets. */
    readonly secretValues: readonly string[];
    /**
     * The run's recorded owner. When given, the Ledger scope is this one,
     * whatever owner the runner's request names: the runner is not trusted
     * to pick the scope it writes to.
     */
    readonly owner?: WorkerPipelineHostRequest['owner'];
    /**
     * Whether an execution is a child run recorded under this run
     * (CAN-6868): a child's attempt names the child. Without it, only the
     * run's own steps open attempts.
     */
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
    // The run's step, or a recorded child's, whose attempt names the child.
    // A child's request names the child beside its run (CAN-6868).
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
      // A resumed checkpoint keeps the agent its run minted; every other
      // attempt is a new agent.
      const agentSessionId = action.resumedAgentSessionId ?? randomUUID();
      const actor = await writer.registerAgent(scope, {
        // Scoped to the run: a session id another run's agent shows in the
        // Ledger names a different actor here.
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
      // A bind that failed is tried again by the next attempt.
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
    // A closed or unknown attempt, or one this attachment lost: fail closed.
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
