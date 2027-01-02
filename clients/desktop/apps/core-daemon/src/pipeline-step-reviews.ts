import { randomUUID } from 'node:crypto';
import {
  createPipelineReviewActions,
  pipelineAgentActionApprovalTarget,
  type PipelineReviewActions,
} from '@canopy/execution-engine/node/ledger-tools/pipeline-agent-actions';
import {
  ReviewPublishPayloadSchema,
  WORKER_PIPELINE_OWNER_AGENT_ACTION_NOT_SENT_TEXT,
  WORKER_PIPELINE_OWNER_AGENT_ACTION_OUTCOME_UNKNOWN_TEXT,
  canopyJsonValueSchemaWithin,
  type WorkerPipelineOwnerAgentActionToolKey,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import { evaluateDaemonApproval } from './agent-claude-turn-approvals';
import type { DaemonApprovalRuleTiersReader } from './approvals';
import type { DaemonReviewPublisher } from './pipeline-review-publisher';
import {
  createPipelineStepReviewRecord,
  type PipelineReviewStep,
} from './pipeline-step-review-record';

const TOOL_SCHEMA_MAX_BYTES = 65_536;
const toolSchema = canopyJsonValueSchemaWithin(TOOL_SCHEMA_MAX_BYTES);
const RUN_ID = /^[a-zA-Z0-9_-]{1,128}$/;

type OpenResult = Extract<
  WorkerPipelineOwnerResult,
  { kind: 'agentActions.open' }
>;
type CallResult = Extract<
  WorkerPipelineOwnerResult,
  { kind: 'agentActions.call' }
>;

export const NO_STEP_REVIEWS: OpenResult = {
  kind: 'agentActions.open',
  tools: null,
};

export interface PipelineReviewAttempt extends PipelineReviewStep {
  readonly step: string;
  readonly harness: 'claude' | 'codex';
  readonly preset: string;
  readonly ended: AbortController;
}

interface HeldTools {
  readonly attempt: PipelineReviewAttempt;
  readonly cwd: string;
  readonly actions: PipelineReviewActions;
}

export interface PipelineStepReviews {
  open(attempt: PipelineReviewAttempt, cwd: string): Promise<OpenResult>;
  call(
    step: string,
    request: {
      readonly toolsKey: string;
      readonly key: WorkerPipelineOwnerAgentActionToolKey;
      readonly arguments: unknown;
      readonly invocationId: string;
    },
    signal: AbortSignal,
  ): Promise<CallResult | undefined>;
}

export function createPipelineStepReviews(options: {
  readonly executionId: string;
  readonly projectId: string;
  readonly accountId: string;
  readonly dataRoot: string;
  readonly rules: DaemonApprovalRuleTiersReader;
  readonly bind: () => Promise<DaemonReviewPublisher | undefined>;
  readonly admitted: () => Promise<boolean>;
  readonly redact: (value: unknown) => { readonly value: unknown } | null;
}): PipelineStepReviews {
  const { projectId } = options;
  const record = createPipelineStepReviewRecord(options);
  const held = new Map<string, HeldTools>();
  let queue: Promise<unknown> = Promise.resolve();

  async function allowed(
    { attempt, cwd }: HeldTools,
    key: WorkerPipelineOwnerAgentActionToolKey,
  ): Promise<boolean> {
    if (!(await options.admitted())) return false;
    const check = pipelineAgentActionApprovalTarget(attempt.harness, key);
    const tiers = await options.rules(projectId);
    return (
      tiers.unreadable.length === 0 &&
      evaluateDaemonApproval(
        { check, workspaceRoot: cwd },
        {
          tiers,
          sessionRules: [
            {
              id: randomUUID(),
              behavior: 'allow',
              target: check,
              createdAt: new Date().toISOString(),
              origin: 'settings',
            },
          ],
        },
      ) === 'allow'
    );
  }

  async function refusal(
    { reviewStep }: PipelineReviewStep,
    key: WorkerPipelineOwnerAgentActionToolKey,
  ): Promise<CallResult> {
    return {
      kind: 'agentActions.call',
      text:
        key === 'dispatch_action' && (await record.mayHavePosted(reviewStep))
          ? WORKER_PIPELINE_OWNER_AGENT_ACTION_OUTCOME_UNKNOWN_TEXT
          : WORKER_PIPELINE_OWNER_AGENT_ACTION_NOT_SENT_TEXT,
      isError: true,
    };
  }

  return {
    open: async (attempt, cwd) => {
      if (
        attempt.preset !== 'dangerous_all' ||
        !RUN_ID.test(options.executionId) ||
        !(await options.admitted())
      )
        return NO_STEP_REVIEWS;
      const publisher = await options.bind();
      if (!publisher || attempt.ended.signal.aborted) return NO_STEP_REVIEWS;
      const actions = createPipelineReviewActions(
        attempt.harness,
        async (request) => {
          const masked = options.redact(request.payload);
          if (masked === null)
            return {
              refusal: 'This workflow run has ended, so nothing was posted.',
            };
          const payload = ReviewPublishPayloadSchema.safeParse(masked.value);
          return payload.success
            ? record.publish(
                attempt,
                { ...request, payload: payload.data },
                publisher,
              )
            : {
                refusal:
                  'Masking a secret left this review incomplete, so nothing was posted. Remove the secret and try again.',
              };
        },
      );
      const toolsKey = randomUUID();
      held.set(toolsKey, { attempt, cwd, actions });
      return {
        kind: 'agentActions.open',
        tools: {
          toolsKey,
          definitions: actions.definitions.map(
            ({ key, description, inputSchema }) => ({
              key,
              description,
              inputSchema: toolSchema.parse(inputSchema),
            }),
          ),
        },
      };
    },
    call: (step, request, signal) => {
      const { key } = request;
      const tools = held.get(request.toolsKey);
      if (!tools) return Promise.resolve(undefined);
      const turn = queue.then(async (): Promise<CallResult> => {
        const usable = (): boolean =>
          tools.attempt.step === step &&
          !tools.attempt.ended.signal.aborted &&
          !signal.aborted;
        if (
          !usable() ||
          !(await allowed(tools, key).catch(() => false)) ||
          !usable()
        )
          return refusal(tools.attempt, key);
        const { text, isError } = await tools.actions.call(
          key,
          request.arguments,
          request.invocationId,
        );
        return { kind: 'agentActions.call', text, isError: isError === true };
      });
      queue = turn.catch(() => undefined);
      return turn;
    },
  };
}
