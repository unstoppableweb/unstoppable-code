import {
  PLAN_DIAGRAM_ERROR_CODES,
  PLAN_DIAGRAM_KINDS,
  PLAN_ERROR_CODES,
  PLAN_RESOURCE,
  type CanopyCallerDescriptor,
  type PlanDiagramGenerateParams,
  type PlanDiagramGenerateResult,
  type PlanScope,
} from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  canopyCancelledError,
} from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { validateId } from '../identifiers';
import { KeyedOutcomes } from '../operations/keyed-outcomes';
import { assertWritable, keyReused } from './daemon-detected-plans';
import type { PlanEngine, PlanScopeIds } from './engine';

export interface DaemonPlanDiagramRequest {
  readonly scope: PlanScope;
  readonly planId: string;
  readonly expectedRevision: number;
  readonly attended: boolean;
}

export type DaemonPlanDiagramOutcome =
  | { readonly outcome: 'result'; readonly result: PlanDiagramGenerateResult }
  | {
      readonly outcome: 'refused';
      readonly reason: 'DIAGRAM_MODEL_UNAVAILABLE';
      readonly message: string;
    }
  | { readonly outcome: 'failed' };

const preDispatchErrors = new WeakSet<object>();

export function markPlanDiagramPreDispatchError<E extends object>(error: E): E {
  preDispatchErrors.add(error);
  return error;
}

export function isPlanDiagramPreDispatchError(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && preDispatchErrors.has(error)
  );
}

export interface DaemonPlanDiagramHost {
  generate(
    request: DaemonPlanDiagramRequest,
    signal: AbortSignal,
    deadlineAt?: string,
  ): Promise<DaemonPlanDiagramOutcome>;
}

function namesEveryKind(kinds: readonly string[]): boolean {
  return PLAN_DIAGRAM_KINDS.every((kind) => kinds.includes(kind));
}

function isPersonCaller(caller: CanopyCallerDescriptor): boolean {
  return (
    caller.principalId === 'local-desktop-user' ||
    caller.principalId.startsWith('remote-device:')
  );
}

function revisionConflict(currentRevision: number): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: PLAN_ERROR_CODES.REVISION_CONFLICT,
    message: 'The plan changed since it was read.',
    details: {
      reason: 'REVISION_CONFLICT',
      currentRevision,
    },
    retry: { kind: 'after_refresh', resource: PLAN_RESOURCE },
  });
}

function diagramModelUnavailable(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: PLAN_DIAGRAM_ERROR_CODES.DIAGRAM_MODEL_UNAVAILABLE,
    message,
    details: { reason: 'DIAGRAM_MODEL_UNAVAILABLE' },
    retry: { kind: 'never' },
  });
}

export function createDaemonPlanDiagramHandler(deps: {
  readonly engine: PlanEngine;
  readonly assertSupportedScope: (scope: PlanScopeIds) => Promise<void>;
  readonly host: DaemonPlanDiagramHost;
}): (
  params: PlanDiagramGenerateParams,
  context: CanopyHandlerContext,
) => Promise<PlanDiagramGenerateResult> {
  const requests = new KeyedOutcomes<PlanDiagramGenerateResult>({
    reusedError: keyReused,
    forget: (error): boolean => isPlanDiagramPreDispatchError(error),
  });

  return async (params, context): Promise<PlanDiagramGenerateResult> => {
    validateId(params.scope.projectId, 'projectId');
    validateId(params.scope.worktreeId, 'worktreeId');
    validateId(params.planId, 'planId');
    if (params.kinds !== undefined && !namesEveryKind(params.kinds))
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message:
          'Diagrams are generated for every kind a plan qualifies for; a subset of kinds is not served yet.',
        retry: { kind: 'never' },
      });
    assertWritable(params.scope.projectId);
    await deps.assertSupportedScope(params.scope);
    return requests.run(context, params, async () => {
      const plan = await deps.engine.get(params.scope, params.planId);
      if (!plan) return { status: 'missing' };
      if (
        params.expectedRevision !== undefined &&
        params.expectedRevision !== plan.latestRevisionNumber
      )
        throw markPlanDiagramPreDispatchError(
          revisionConflict(plan.latestRevisionNumber),
        );
      if (context.signal.aborted)
        throw markPlanDiagramPreDispatchError(canopyCancelledError());
      const answer = await deps.host.generate(
        {
          scope: params.scope,
          planId: params.planId,
          expectedRevision: plan.latestRevisionNumber,
          attended: isPersonCaller(context.caller),
        },
        context.signal,
        context.metadata.deadlineAt,
      );
      if (answer.outcome === 'result') {
        if (answer.result.status === 'missing') return { status: 'missing' };
        return {
          status: answer.result.status,
          revision: answer.result.revision ?? plan.latestRevisionNumber,
        };
      }
      if (answer.outcome === 'refused')
        throw markPlanDiagramPreDispatchError(
          diagramModelUnavailable(answer.message),
        );
      throw new CanopyOperationError({
        kind: 'internal',
        message: 'Plan diagram generation failed.',
        retry: { kind: 'never' },
      });
    });
  };
}
