import {
  canopyJsonValueSchemaWithin,
  WORKER_PIPELINE_OWNER_TOOL_JSON_MAX_BYTES,
  type WorkerPipelineHostRequest,
  type WorkerPipelineOwnerRequest,
} from '@canopy/protocol/canopy-core';
import { TOOL_NOT_CHECKED } from '@canopy/execution-engine/builtin-actions/agent-prompt/tool-approvals';
import type { ExecutionRuntime } from '../executor/types';
import { startToolApprovalRoute } from '../tool-approval-route';
import {
  PIPELINE_OWNER_DEADLINE_MS,
  type PipelineOwnerClient,
} from './owner-client';
import { expectKind } from './owner-ports';

export const AGENT_STEP_UNCONFIRMED =
  "Couldn't confirm the account this step used, so its result was not accepted. Run the workflow again.";

const toolInputJson = canopyJsonValueSchemaWithin(
  WORKER_PIPELINE_OWNER_TOOL_JSON_MAX_BYTES,
);
const NEVER = new AbortController().signal;

export function createDaemonAgentStepPort(
  client: PipelineOwnerClient,
  run: {
    readonly executionId: string;
    readonly owner: WorkerPipelineHostRequest['owner'];
    readonly accountType?: 'subscription';
  },
): NonNullable<ExecutionRuntime['openAgentStep']> {
  const { accountType, ...identity } = run;
  return async ({ jobId, stepId, attempt, iteration, ...step }) => {
    const ask = (
      body: WorkerPipelineOwnerRequest,
      deadlineMs: number,
      signal: AbortSignal,
    ): ReturnType<PipelineOwnerClient['request']> =>
      client.request(
        body,
        {
          ...identity,
          childExecutionId:
            step.executionId === identity.executionId ? null : step.executionId,
          jobId,
          stepId,
          attempt,
          iteration,
          deadlineMs,
        },
        signal,
      );
    const { outcome } = expectKind(
      await ask(
        {
          action: 'owner.agentStep.open',
          model: step.model,
          cwd: step.cwd,
          planMode: step.planMode,
          structuredOutput: step.structuredOutput,
        },
        PIPELINE_OWNER_DEADLINE_MS.short,
        step.signal,
      ),
      'agentStep.open',
    );
    if (outcome.kind === 'refused') return outcome;
    const { stepKey } = outcome;
    const over = new AbortController();
    const stopped = new AbortController();
    const close = async (cancelled: boolean): Promise<string | null> => {
      over.abort();
      try {
        return expectKind(
          await ask(
            { action: 'owner.agentStep.close', stepKey, cancelled },
            PIPELINE_OWNER_DEADLINE_MS.short,
            NEVER,
          ),
          'agentStep.close',
        ).refusal;
      } catch {
        return AGENT_STEP_UNCONFIRMED;
      }
    };
    let route: Awaited<ReturnType<typeof startToolApprovalRoute>>;
    try {
      route = await startToolApprovalRoute(async (call, signal) => {
        const toolInput = toolInputJson.safeParse(call.toolInput).data;
        if (toolInput === undefined || over.signal.aborted)
          return TOOL_NOT_CHECKED;
        return expectKind(
          await ask(
            { action: 'owner.agentStep.toolCall', stepKey, ...call, toolInput },
            PIPELINE_OWNER_DEADLINE_MS.short,
            AbortSignal.any([signal, over.signal]),
          ),
          'agentStep.toolCall',
        ).denial;
      });
    } catch (error) {
      await close(true);
      throw error;
    }
    void ask(
      { action: 'owner.agentStep.watch', stepKey },
      PIPELINE_OWNER_DEADLINE_MS.long,
      over.signal,
    ).then(
      () => stopped.abort(),
      () => {
        if (!over.signal.aborted) stopped.abort();
      },
    );
    let closing: Promise<string | null> | undefined;
    return {
      kind: 'opened',
      ...(accountType && { accountType }),
      approvals: { url: route.url, token: route.token },
      stopped: stopped.signal,
      close: (cancelled) =>
        (closing ??= close(cancelled).finally(() => route.close())),
    };
  };
}
