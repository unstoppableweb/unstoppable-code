import { randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  PipelineHostUnavailableError,
  type PipelineOwnerChannel,
} from '@canopy/core-runtime/node/pipeline';
import {
  markPlanDiagramPreDispatchError,
  type DaemonPlanDiagramHost,
  type DaemonPlanDiagramOutcome,
  type DaemonPlanDiagramRequest,
} from '@canopy/core-runtime/node/plans/daemon-plan-reads';
import { WORKER_PIPELINE_OWNER_SERVED_REVISIONS } from '@canopy/protocol/canopy-core';

export interface PlanDiagramControlBroker {
  servesOwner: PipelineOwnerChannel['broker']['servesOwner'];
  raiseOwner: PipelineOwnerChannel['broker']['raiseOwner'];
}

export interface PlanDiagramControlOwner {
  readonly broker: PlanDiagramControlBroker;
  readonly ownerSubscribed: PipelineOwnerChannel['ownerSubscribed'];
}

const GENERATE_ACTION = 'owner.plan.diagram.generate';
const GENERATE_DEFAULT_DEADLINE_MS = 30_000;
const DEFAULT_MODEL_UNAVAILABLE_MESSAGE =
  'No execution harness is available for the configured diagram model.';

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException('Aborted', 'AbortError');
}

function generateCancelled(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'cancelled',
    message: 'Plan diagram generation request was cancelled.',
    retry: { kind: 'never' },
  });
}

function ownerUnavailable(
  retry: 'same_idempotency_key' | 'never',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The desktop plan-diagram host is unavailable.',
    retry: { kind: retry },
  });
}

function ownerUnserved(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      'The desktop plan-diagram host does not serve plan diagram generation.',
    retry: { kind: 'never' },
  });
}

function generateTimedOut(
  retry: 'same_idempotency_key' | 'never',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'deadline_exceeded',
    message: 'Plan diagram generation request timed out.',
    retry: { kind: retry },
  });
}

function effectiveTimeoutMs(maxMs: number, deadlineAt?: string): number {
  if (deadlineAt === undefined) return maxMs;
  const remaining = Date.parse(deadlineAt) - Date.now();
  if (!Number.isFinite(remaining)) return maxMs;
  if (remaining <= 0)
    throw markPlanDiagramPreDispatchError(
      generateTimedOut('same_idempotency_key'),
    );
  return Math.min(maxMs, Math.max(1, Math.trunc(remaining)));
}

/**
 * CAN-9910: owner-channel adapter for `owner.plan.diagram.generate` under the
 * reserved `core:plan` scope.
 */
export function createDaemonPlanDiagramHost(
  owner: PlanDiagramControlOwner,
  options: { readonly deadlineMs?: number } = {},
): DaemonPlanDiagramHost {
  const rev = WORKER_PIPELINE_OWNER_SERVED_REVISIONS[GENERATE_ACTION];
  const maxMs = options.deadlineMs ?? GENERATE_DEFAULT_DEADLINE_MS;
  const { broker, ownerSubscribed } = owner;

  const serves = (): boolean =>
    ownerSubscribed() && broker.servesOwner(GENERATE_ACTION, rev);

  return {
    async generate(
      input: DaemonPlanDiagramRequest,
      signal: AbortSignal,
      deadlineAt?: string,
    ): Promise<DaemonPlanDiagramOutcome> {
      if (signal.aborted)
        throw markPlanDiagramPreDispatchError(abortError(signal));
      if (!ownerSubscribed())
        throw markPlanDiagramPreDispatchError(
          ownerUnavailable('same_idempotency_key'),
        );
      if (!serves()) throw markPlanDiagramPreDispatchError(ownerUnserved());
      const budgetMs = effectiveTimeoutMs(maxMs, deadlineAt);
      const timeoutSignal = AbortSignal.timeout(budgetMs);
      const bound = AbortSignal.any([signal, timeoutSignal]);
      const request: Parameters<typeof broker.raiseOwner>[0] = {
        requestId: randomUUID(),
        executionId: 'core:plan',
        jobId: '_diagram',
        stepId: '_diagram',
        childExecutionId: null,
        attempt: 0,
        iteration: 0,
        owner: null,
        deadlineAt: new Date(Date.now() + budgetMs).toISOString(),
        request: {
          action: GENERATE_ACTION,
          scope: input.scope,
          planId: input.planId,
          expectedRevision: input.expectedRevision,
          attended: input.attended,
        },
      };
      let response: Awaited<ReturnType<typeof broker.raiseOwner>>;
      try {
        response = await broker.raiseOwner(request, bound);
      } catch (error) {
        if (signal.aborted) throw generateCancelled();
        if (timeoutSignal.aborted) throw generateTimedOut('never');
        if (error instanceof PipelineHostUnavailableError || !serves())
          throw ownerUnavailable('never');
        throw new CanopyOperationError(
          {
            kind: 'internal',
            message: 'Plan diagram generation failed.',
            retry: { kind: 'never' },
          },
          error,
        );
      }
      const value =
        response.result.status === 'owner' ? response.result.value : null;
      if (value?.kind !== 'plan.diagram.generate') return { outcome: 'failed' };
      if (value.outcome === 'result' && value.status !== undefined) {
        return {
          outcome: 'result',
          result:
            value.status === 'missing'
              ? { status: 'missing' }
              : {
                  status: value.status,
                  revision: value.revision ?? input.expectedRevision,
                },
        };
      }
      if (
        value.outcome === 'refused' &&
        value.reason === 'DIAGRAM_MODEL_UNAVAILABLE'
      ) {
        return {
          outcome: 'refused',
          reason: 'DIAGRAM_MODEL_UNAVAILABLE',
          message: value.message?.trim() || DEFAULT_MODEL_UNAVAILABLE_MESSAGE,
        };
      }
      return { outcome: 'failed' };
    },
  };
}
