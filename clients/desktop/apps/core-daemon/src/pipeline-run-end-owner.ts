import { randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { PipelineHostHandlers } from '@canopy/core-runtime/node/pipeline/host';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import {
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  type WorkerPipelineExecution,
} from '@canopy/protocol/canopy-core';

export const PIPELINE_RUN_END_SCOPE = 'core:pipeline-cancel';
export const PIPELINE_RUN_END_ACTION = 'owner.pipeline.run.end';
const PIPELINE_RUN_END_REVISION =
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS[PIPELINE_RUN_END_ACTION];

export const PIPELINE_RUN_END_WAIT_MS = 45_000;

type CancelHandler = NonNullable<
  PipelineHostHandlers['instructions']['worker.pipeline.execution.cancel']
>;

export interface PipelineRunEndOptions {
  readonly owner: Pick<
    PipelineOwnerChannel,
    'broker' | 'onOwnerEpochEnd' | 'ownerProcessId'
  >;
  readonly readOwnerPid: (executionId: string) => Promise<number | undefined>;
  readonly read: (
    executionId: string,
  ) => Promise<WorkerPipelineExecution | null>;
  readonly waitMs?: number;
}

function notEnded(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message,
    retry: { kind: 'same_request' },
  });
}

function isLive({ status }: WorkerPipelineExecution): boolean {
  return status === 'running' || status === 'pending';
}

async function askOwner(
  executionId: string,
  { owner, waitMs = PIPELINE_RUN_END_WAIT_MS }: PipelineRunEndOptions,
  signal: AbortSignal,
): Promise<void> {
  const left = new AbortController();
  const stop = owner.onOwnerEpochEnd(() => left.abort());
  try {
    await owner.broker.raiseOwner(
      {
        requestId: randomUUID(),
        executionId: PIPELINE_RUN_END_SCOPE,
        jobId: '_run',
        stepId: '_run_end',
        childExecutionId: null,
        attempt: 0,
        iteration: 0,
        owner: null,
        deadlineAt: new Date(Date.now() + waitMs).toISOString(),
        request: { action: PIPELINE_RUN_END_ACTION, executionId },
      },
      AbortSignal.any([signal, left.signal, AbortSignal.timeout(waitMs)]),
    );
  } catch {
    if (left.signal.aborted)
      throw notEnded(
        'The app that runs this workflow disconnected before it stopped it. Try again.',
      );
    throw notEnded(
      'The app that runs this workflow did not stop it in time. Try again.',
    );
  } finally {
    stop();
  }
}

export function withPipelineRunEnd(
  cancel: CancelHandler,
  options: PipelineRunEndOptions,
): CancelHandler {
  return async (params, context) => {
    const answer = await cancel(params, context);
    if (params.mode === 'drain' || !isLive(answer.execution)) return answer;
    const { owner } = options;
    const { executionId } = params;
    const app = owner.ownerProcessId();
    if (app === undefined || (await options.readOwnerPid(executionId)) !== app)
      return answer;
    if (
      !owner.broker.servesOwner(
        PIPELINE_RUN_END_ACTION,
        PIPELINE_RUN_END_REVISION,
      )
    )
      throw notEnded(
        'The app that runs this workflow cannot be asked to stop it. Restart the app, then try again.',
      );
    await askOwner(executionId, options, context.signal);
    const ended = await options.read(executionId);
    if (!ended || isLive(ended))
      throw notEnded(
        'The app that runs this workflow could not stop it. Try again.',
      );
    return { execution: ended };
  };
}

export type PipelineCancelNotice = (
  executionId: string,
) => (canceled: boolean) => void;

export function withPipelineCancelNotice(
  cancel: CancelHandler,
  begin: PipelineCancelNotice,
): CancelHandler {
  return async (params, context) => {
    if (params.mode === 'drain') return cancel(params, context);
    const over = begin(params.executionId);
    try {
      const answer = await cancel(params, context);
      const { status } = answer.execution;
      over(status !== 'success' && status !== 'failure');
      return answer;
    } catch (error) {
      over(false);
      throw error;
    }
  };
}
