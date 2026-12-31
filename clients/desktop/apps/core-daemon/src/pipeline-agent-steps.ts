import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import {
  CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE,
  CLAUDE_WORKER_APPROVAL_FAILED_MESSAGE,
  CLAUDE_WORKER_LEFT_FOLDER_MESSAGE,
  type ClaudeWorkerToolApprovalPort,
} from '@canopy/core-runtime/node/agent/host-requests';
import type {
  PipelineHostLaunch,
  PipelineNoAppRun,
} from '@canopy/core-runtime/node/pipeline/host';
import type {
  WorkerPipelineHostRequest,
  WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import { daemonModelPin } from './preference-model-facts';
import {
  DaemonAgentStepRefusedError,
  type DaemonAgentStepRefusalCode,
} from './pipeline-agent-refusals';
import type { PreparedDaemonAgentRun } from './pipeline-agent-runs';

const UNWATCHED_STEP_MS = 30_000;
const STRUCTURED_OUTPUT_TOOL = 'StructuredOutput';

type StepRequest = WorkerPipelineHostRequest['request'];
type RequestOf<Action extends StepRequest['action']> = Extract<
  StepRequest,
  { action: Action }
>;
type ApprovalSession = Awaited<
  ReturnType<ClaudeWorkerToolApprovalPort['open']>
>;

interface OpenStep {
  readonly executionId: string;
  readonly cwd: string;
  readonly structuredOutput: boolean;
  readonly session: ApprovalSession;
  readonly live: AbortSignal;
  readonly outcome: Promise<string | null>;
  end(cancelled: boolean): void;
  watch(signal: AbortSignal): Promise<string | null>;
}

export type AdmittedDaemonAgentRun = PipelineHostLaunch &
  Required<Pick<PipelineHostLaunch, 'agentPayer' | 'agentSteps'>>;

export interface DaemonAgentSteps {
  admit(
    start: PipelineHostLaunch,
    run: PreparedDaemonAgentRun,
  ): AdmittedDaemonAgentRun;
  forget(executionId: string): void;
  answer(
    run: PipelineNoAppRun,
    request: WorkerPipelineHostRequest,
    signal: AbortSignal,
  ): Promise<WorkerPipelineOwnerResult | undefined>;
}

const reasonOf = (error: unknown): string =>
  error instanceof DaemonAgentStepRefusedError
    ? error.refusal.reason
    : new DaemonAgentStepRefusedError('sign_in_unreadable').refusal.reason;
const refused = (code: DaemonAgentStepRefusalCode): string =>
  new DaemonAgentStepRefusedError(code).refusal.reason;

function createGate(): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
} {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve: () => resolve() };
}

async function isSameFolder(first: string, second: string): Promise<boolean> {
  if (first === second) return true;
  try {
    return (await realpath(first)) === (await realpath(second));
  } catch {
    return false;
  }
}

export function createDaemonAgentSteps({
  approvals,
  unwatchedMs = UNWATCHED_STEP_MS,
}: {
  readonly approvals: Pick<ClaudeWorkerToolApprovalPort, 'open'>;
  readonly unwatchedMs?: number;
}): DaemonAgentSteps {
  const runs = new Map<string, PreparedDaemonAgentRun>();
  const steps = new Map<string, OpenStep>();

  const open = async (
    prepared: PreparedDaemonAgentRun,
    { identity }: PipelineNoAppRun,
    {
      model,
      cwd,
      planMode,
      structuredOutput,
    }: RequestOf<'owner.agentStep.open'>,
    signal: AbortSignal,
  ): Promise<
    Extract<WorkerPipelineOwnerResult, { kind: 'agentStep.open' }>
  > => {
    const { executionId, workspaceId, worktreeId } = identity;
    const stepKey = randomUUID();
    const cancelled = new AbortController();
    const processEnded = createGate();
    const opened = createGate();
    let unwatched: ReturnType<typeof setTimeout> | undefined;
    const end = (wasCancelled: boolean): void => {
      clearTimeout(unwatched);
      if (wasCancelled) cancelled.abort();
      processEnded.resolve();
    };
    const expectWatcher = (): void => {
      clearTimeout(unwatched);
      unwatched = setTimeout(() => end(true), unwatchedMs);
      unwatched.unref();
    };
    const outcome: Promise<string | null> = prepared
      .runStep(model, cancelled.signal, async (live) => {
        const session = await approvals.open(
          {
            workerSessionId: stepKey,
            ...(workspaceId !== null && { workspaceId }),
            ...(worktreeId !== null && { worktreeId }),
            cwd,
            mode: 'auto',
            planMode,
            allowances: [],
          },
          live,
        );
        steps.set(stepKey, {
          executionId,
          cwd,
          structuredOutput,
          session,
          live,
          outcome,
          end,
          watch: (asking) =>
            new Promise((resolve) => {
              clearTimeout(unwatched);
              const stopped = (): void => resolve(reasonOf(live.reason));
              if (live.aborted) stopped();
              else live.addEventListener('abort', stopped, { once: true });
              asking.addEventListener(
                'abort',
                () => {
                  live.removeEventListener('abort', stopped);
                  expectWatcher();
                  resolve(null);
                },
                { once: true },
              );
            }),
        });
        expectWatcher();
        opened.resolve();
        try {
          await processEnded.promise;
        } finally {
          steps.delete(stepKey);
          await session.close();
        }
      })
      .then(() => null, reasonOf);
    const withdraw = (): void => end(true);
    signal.addEventListener('abort', withdraw, { once: true });
    const refusal = await Promise.race([
      opened.promise.then(() => null),
      outcome.then((reason) => reason ?? refused('work_changed')),
    ]);
    signal.removeEventListener('abort', withdraw);
    return {
      kind: 'agentStep.open',
      outcome:
        refusal === null
          ? { kind: 'opened', stepKey }
          : { kind: 'refused', reason: refusal },
    };
  };

  const denialOf = async (
    step: OpenStep,
    call: RequestOf<'owner.agentStep.toolCall'>,
    signal: AbortSignal,
  ): Promise<string | null> => {
    if (step.live.aborted) return CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE;
    if (!(await isSameFolder(step.cwd, call.cwd)))
      return CLAUDE_WORKER_LEFT_FOLDER_MESSAGE;
    const { toolName, toolInput, toolUseId } = call;
    if (toolName === STRUCTURED_OUTPUT_TOOL && step.structuredOutput)
      return null;
    const decision = await step.session.decide(
      { toolName, toolInput, toolUseId, cwd: call.cwd },
      signal,
    );
    if (step.live.aborted) return CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE;
    if (decision.decision === 'allow') return null;
    return decision.message || CLAUDE_WORKER_APPROVAL_FAILED_MESSAGE;
  };

  return {
    admit(start, run) {
      runs.set(start.params.executionId, run);
      const { accountType, payer } = run.account;
      const { route, identityDigest } = payer;
      return {
        ...start,
        agentSteps: 'daemon',
        agentPayer: { route, identityDigest, accountType },
        launch: { ...start.launch, ...run.launch },
      };
    },
    forget(executionId) {
      runs.delete(executionId);
      for (const step of [...steps.values()])
        if (step.executionId === executionId) step.end(true);
    },
    async answer(run, { request }, signal) {
      const { executionId } = run.identity;
      const prepared = runs.get(executionId);
      if (!prepared) return undefined;
      const takes = (model: string | undefined): model is string =>
        model !== undefined &&
        prepared.models.has(daemonModelPin(model)?.id ?? model);
      const stepOf = (stepKey: string): OpenStep | undefined => {
        const step = steps.get(stepKey);
        return step?.executionId === executionId ? step : undefined;
      };
      switch (request.action) {
        case 'owner.agentStep.open':
          return open(prepared, run, request, signal);
        case 'owner.agentStep.toolCall': {
          const step = stepOf(request.stepKey);
          return {
            kind: 'agentStep.toolCall',
            denial: step
              ? await denialOf(step, request, signal)
              : CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE,
          };
        }
        case 'owner.agentStep.watch':
          return {
            kind: 'agentStep.watch',
            refusal: await (stepOf(request.stepKey)?.watch(signal) ??
              refused('work_changed')),
          };
        case 'owner.agentStep.close': {
          const step = stepOf(request.stepKey);
          step?.end(request.cancelled);
          return {
            kind: 'agentStep.close',
            refusal: step ? await step.outcome : refused('sign_in_unreadable'),
          };
        }
        case 'owner.model.invocation':
          return request.harness === 'claude' && takes(request.model)
            ? {
                kind: 'model.invocation',
                source: 'claude-managed',
                harness: 'claude',
                runtimeModel: request.model,
                aiCreditsRouted: false,
                modelGatewayRouted: false,
                accountProxyRouted: false,
              }
            : undefined;
        case 'owner.model.routing':
          return request.provider === 'claude' && takes(request.model)
            ? { kind: 'model.routing', override: null }
            : undefined;
        case 'owner.model.policy':
          return {
            kind: 'model.policy',
            answer: request.check === 'blocked' && !takes(request.modelId),
          };
        case 'owner.model.gatewayRoute':
          return {
            kind: 'model.gatewayRoute',
            refusal: takes(request.modelId) ? null : refused('work_changed'),
          };
        case 'owner.model.release':
          return { kind: 'model.release' };
        case 'owner.model.policyRefusal':
          return { kind: 'model.policyRefusal' };
        case 'owner.claude.modAdmission':
          return { kind: 'claude.modAdmission', context: null };
        case 'owner.ledger.open':
          return { kind: 'ledger.open', attempt: null };
        default:
          return undefined;
      }
    },
  };
}
