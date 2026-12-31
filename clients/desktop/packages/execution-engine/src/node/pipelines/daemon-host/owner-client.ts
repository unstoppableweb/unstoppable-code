import { randomUUID } from 'node:crypto';
import type { PipelineOwnerSettlement } from '@canopy/core-runtime/node/pipeline';
import type { PipelineHostSettlement } from '@canopy/core-runtime/node/pipeline/host';
import type {
  WorkerPipelineHostRequest,
  WorkerPipelineOwnerRequest,
} from '@canopy/protocol/canopy-core';
import type { DaemonHostStepChannel } from './host-steps';

export interface PipelineOwnerStep {
  readonly executionId: string;
  readonly childExecutionId: string | null;
  readonly jobId: string;
  readonly stepId: string;
  readonly attempt: number;
  readonly iteration: number;
  readonly owner: WorkerPipelineHostRequest['owner'];
  readonly deadlineMs: number;
}

export interface PipelineOwnerClient {
  request(
    body: WorkerPipelineOwnerRequest,
    step: PipelineOwnerStep,
    signal: AbortSignal,
  ): Promise<PipelineOwnerSettlement>;
}

export interface PipelineOwnerClientHost extends PipelineOwnerClient {
  settle(requestId: string, settlement: PipelineHostSettlement): boolean;
  close(): void;
}

export const PIPELINE_OWNER_DEADLINE_MS = Object.freeze({
  long: 86_400_000,
  short: 120_000,
  start: 10_000,
});

export const PIPELINE_OWNER_NOT_ANSWERING =
  'The app that started this workflow run is not answering.';
const WITHDRAWN_MESSAGE = 'The owner request was withdrawn.';
const UNANSWERED = 'The app could not answer this workflow step.';

interface Waiting {
  settle(settlement: PipelineHostSettlement): void;
  close(): void;
}

export interface PipelineOwnerClientOptions {
  readonly minimumDeadlineMs?: () => number | undefined;
}

export function createPipelineOwnerClient(
  channel: DaemonHostStepChannel,
  options: PipelineOwnerClientOptions = {},
): PipelineOwnerClientHost {
  const waiting = new Map<string, Waiting>();
  let closed = false;
  const deadlineOf = (deadlineMs: number): number => {
    const minimum = options.minimumDeadlineMs?.();
    return minimum !== undefined &&
      deadlineMs >= PIPELINE_OWNER_DEADLINE_MS.short
      ? Math.max(deadlineMs, minimum)
      : deadlineMs;
  };
  return {
    request(body, step, signal): Promise<PipelineOwnerSettlement> {
      const deadlineMs = deadlineOf(step.deadlineMs);
      if (closed) return Promise.reject(new Error(WITHDRAWN_MESSAGE));
      const { executionId } = step;
      const requestId = `owner:${executionId}:${randomUUID()}`;
      return new Promise<PipelineOwnerSettlement>((resolve, reject) => {
        const finish = (): void => {
          waiting.delete(requestId);
          signal.removeEventListener('abort', aborted);
          clearTimeout(deadline);
        };
        function aborted(): void {
          finish();
          channel.withdraw(executionId, requestId);
          const reason: unknown = signal.reason;
          reject(
            reason instanceof Error ? reason : new Error(WITHDRAWN_MESSAGE),
          );
        }
        if (signal.aborted) {
          const reason: unknown = signal.reason;
          reject(
            reason instanceof Error ? reason : new Error(WITHDRAWN_MESSAGE),
          );
          return;
        }
        waiting.set(requestId, {
          settle(settlement): void {
            finish();
            if (settlement.kind === 'owner') resolve(settlement.settlement);
            else if (settlement.kind === 'unavailable')
              reject(new Error(PIPELINE_OWNER_NOT_ANSWERING));
            else reject(new Error(UNANSWERED));
          },
          close(): void {
            finish();
            reject(new Error(WITHDRAWN_MESSAGE));
          },
        });
        signal.addEventListener('abort', aborted, { once: true });
        const deadline = setTimeout(() => {
          finish();
          channel.withdraw(executionId, requestId);
          reject(new Error(PIPELINE_OWNER_NOT_ANSWERING));
        }, deadlineMs);
        channel.raise({
          requestId,
          executionId,
          jobId: step.jobId,
          stepId: step.stepId,
          childExecutionId: step.childExecutionId,
          attempt: step.attempt,
          iteration: step.iteration,
          owner: step.owner,
          deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
          request: body,
        });
      });
    },
    settle(requestId, settlement): boolean {
      const call = waiting.get(requestId);
      if (!call) return false;
      call.settle(settlement);
      return true;
    },
    close(): void {
      closed = true;
      for (const call of [...waiting.values()]) call.close();
      waiting.clear();
    },
  };
}
