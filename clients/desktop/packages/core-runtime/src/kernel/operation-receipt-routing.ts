import {
  WORKER_OPERATION_RECEIPT_INSTRUCTION_DEFINITIONS,
  WORKER_OPERATION_RECEIPT_QUERY_DEFINITIONS,
  WorkerOperationReceiptGetParamsSchema,
  WorkerOperationReceiptGetResultSchema,
  WorkerOperationReceiptSealParamsSchema,
  type CanopyInstructionDefinitionMap,
  type WorkerOperationReceiptGetResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../runtime/errors';
import type { CanopyHandlerContext } from '../runtime/types';
import {
  OPERATION_RECEIPT_SEAL,
  lookupTargetFor,
  sealTargetFor,
  type createWorkerOperationReceiptQuery,
  type createWorkerOperationReceiptSeal,
} from '../runtime/worker-operation-receipts';
import { peerScopedDispatchTag } from '../runtime/dispatch-tag-scope';
import { peerScopedIdempotencyKey } from './peer-scoped-idempotency';
import type { RuntimeModule } from './runtime-profile-graph';

export const OPERATION_RECEIPT_QUERY = 'worker.operation.receipt.get';
export { OPERATION_RECEIPT_SEAL };

type Handler = (params: unknown, context: CanopyHandlerContext) => unknown;

function sealParams(
  raw: unknown,
): ReturnType<typeof WorkerOperationReceiptSealParamsSchema.parse> {
  if (typeof raw !== 'object' || raw === null || !('_meta' in raw))
    return WorkerOperationReceiptSealParamsSchema.parse(raw);
  return WorkerOperationReceiptSealParamsSchema.parse(
    Object.fromEntries(
      Object.entries(raw).filter(([name]) => name !== '_meta'),
    ),
  );
}

export interface OperationReceiptState {
  query?: ReturnType<typeof createWorkerOperationReceiptQuery>;
  seal?: ReturnType<typeof createWorkerOperationReceiptSeal>;
  daemonEpoch?: string;
  workerIncarnation?: () => number;
}

export function operationReceiptModule(
  state: OperationReceiptState,
): RuntimeModule {
  return {
    name: 'worker.operation.receipts',
    plane: 'worker',
    definitions: {
      queries: WORKER_OPERATION_RECEIPT_QUERY_DEFINITIONS,
      instructions: WORKER_OPERATION_RECEIPT_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        [OPERATION_RECEIPT_QUERY]: (params, context) => {
          if (!state.query)
            throw new Error('The operation receipt query is not composed');
          return state.query(
            WorkerOperationReceiptGetParamsSchema.parse(params),
            context,
          );
        },
      },
      instructions: {
        [OPERATION_RECEIPT_SEAL]: (params, context) => {
          if (!state.seal)
            throw new Error('The operation receipt seal is not composed');
          return state.seal(sealParams(params), context);
        },
      },
      streams: {},
    },
  };
}

export { scopeForwardedDispatchTags } from '../runtime/dispatch-tag-scope';

interface RouteOptions {
  instructions: CanopyInstructionDefinitionMap;
  peerScopedIdempotency: ReadonlySet<string>;
  state: OperationReceiptState;
}

function answeringEpoch(
  state: OperationReceiptState,
  incarnation: number | undefined,
): string | undefined {
  const epoch = state.daemonEpoch;
  if (epoch === undefined) return undefined;
  return incarnation !== undefined && incarnation > 1
    ? `${epoch}/worker-${incarnation}`
    : epoch;
}

async function forwardScoped(
  forward: Handler,
  scoped: unknown,
  context: CanopyHandlerContext,
  state: OperationReceiptState,
  kind: 'lookup' | 'seal',
): Promise<WorkerOperationReceiptGetResult> {
  const { workerIncarnation } = state;
  const before = workerIncarnation?.();
  const result = WorkerOperationReceiptGetResultSchema.parse(
    await forward(scoped, context),
  );
  const incarnation = workerIncarnation?.();
  const changed = incarnation !== before;
  const unknown =
    kind === 'seal'
      ? changed
      : incarnation !== undefined && (incarnation > 1 || changed);
  const receipt =
    unknown && result.receipt.state === 'absent'
      ? { state: 'forgotten' as const }
      : result.receipt;
  return {
    ...result,
    receipt,
    daemonEpoch: answeringEpoch(state, incarnation) ?? result.daemonEpoch,
  };
}

function epochChanged(current: string | undefined): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.operation.receipt.epochChanged',
    message:
      'The daemon or its worker restarted since this dispatch was sent, so its outcome can no longer be learned.',
    ...(current !== undefined && { details: { daemonEpoch: current } }),
    retry: { kind: 'never' },
  });
}

export function routeOperationReceiptLookups(
  queries: Readonly<Record<string, Handler>>,
  options: RouteOptions,
): Readonly<Record<string, Handler>> {
  const forward = queries[OPERATION_RECEIPT_QUERY];
  if (!forward) return queries;
  return {
    ...queries,
    [OPERATION_RECEIPT_QUERY]: async (
      raw: unknown,
      context: CanopyHandlerContext,
    ): Promise<WorkerOperationReceiptGetResult> => {
      const params = WorkerOperationReceiptGetParamsSchema.parse(raw);
      lookupTargetFor(options.instructions, params.operation, context.caller);
      const scoped =
        'dispatchId' in params
          ? {
              ...params,
              dispatchId: peerScopedDispatchTag(
                context.caller,
                params.dispatchId,
              ),
            }
          : options.peerScopedIdempotency.has(params.operation)
            ? {
                ...params,
                idempotencyKey: peerScopedIdempotencyKey(
                  context.caller,
                  params.idempotencyKey,
                ),
              }
            : params;
      return await forwardScoped(
        forward,
        scoped,
        context,
        options.state,
        'lookup',
      );
    },
  };
}

export function routeOperationReceiptSeals(
  instructions: Readonly<Record<string, Handler>>,
  options: RouteOptions,
): Readonly<Record<string, Handler>> {
  const forward = instructions[OPERATION_RECEIPT_SEAL];
  if (!forward) return instructions;
  return {
    ...instructions,
    [OPERATION_RECEIPT_SEAL]: async (
      raw: unknown,
      context: CanopyHandlerContext,
    ): Promise<WorkerOperationReceiptGetResult> => {
      const params = sealParams(raw);
      sealTargetFor(options.instructions, params.operation, context.caller);
      const current = answeringEpoch(
        options.state,
        options.state.workerIncarnation?.(),
      );
      if (current === undefined || params.expectedEpoch !== current)
        throw epochChanged(current);
      const scoped = {
        ...params,
        dispatchId: peerScopedDispatchTag(context.caller, params.dispatchId),
      };
      return await forwardScoped(
        forward,
        scoped,
        context,
        options.state,
        'seal',
      );
    },
  };
}
