import type {
  CanopyCallerDescriptor,
  CanopyInstructionDefinitionMap,
  WorkerOperationReceiptGetParams,
  WorkerOperationReceiptGetResult,
  WorkerOperationReceiptSealParams,
} from '@canopy/protocol/canopy-core';

import { CanopyOperationError, canopyPermissionDeniedError } from './errors';
import type { CanopyHandlerContext } from './types';
import type { WorkerExecutorReceipts } from './worker-executor-receipts';

export const OPERATION_RECEIPT_SEAL = 'worker.operation.receipt.seal';

function refusal(
  code:
    | 'worker.operation.receipt.unknownOperation'
    | 'worker.operation.receipt.keyMismatch',
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code,
    message,
    retry: { kind: 'never' },
  });
}

export function receiptTargetFor(
  instructions: CanopyInstructionDefinitionMap,
  operation: string,
  caller: CanopyCallerDescriptor,
): CanopyInstructionDefinitionMap[string] | undefined {
  const definition =
    operation !== OPERATION_RECEIPT_SEAL &&
    Object.prototype.hasOwnProperty.call(instructions, operation)
      ? instructions[operation]
      : undefined;
  if (!definition) return undefined;
  const grants = new Set(caller.grants);
  if (definition.requiredGrants.some((grant) => !grants.has(grant)))
    throw canopyPermissionDeniedError();
  return definition;
}

export function sealTargetFor(
  instructions: CanopyInstructionDefinitionMap,
  operation: string,
  caller: CanopyCallerDescriptor,
): CanopyInstructionDefinitionMap[string] {
  const definition = receiptTargetFor(instructions, operation, caller);
  if (!definition || definition.requiredGrants.length === 0)
    throw canopyPermissionDeniedError();
  return definition;
}

export function lookupTargetFor(
  instructions: CanopyInstructionDefinitionMap,
  operation: string,
  caller: CanopyCallerDescriptor,
): CanopyInstructionDefinitionMap[string] {
  const definition = receiptTargetFor(instructions, operation, caller);
  if (!definition)
    throw refusal(
      'worker.operation.receipt.unknownOperation',
      'This worker runs no instruction by that name.',
    );
  return definition;
}

interface ReceiptOptions {
  receipts: Pick<WorkerExecutorReceipts, 'lookup' | 'seal'>;
  instructions: CanopyInstructionDefinitionMap;
  daemonEpoch: () => string;
}

export function createWorkerOperationReceiptQuery(
  options: ReceiptOptions,
): (
  params: WorkerOperationReceiptGetParams,
  context: CanopyHandlerContext,
) => WorkerOperationReceiptGetResult {
  return (params, context) => {
    const definition = lookupTargetFor(
      options.instructions,
      params.operation,
      context.caller,
    );
    if ('idempotencyKey' in params && definition.idempotency !== 'keyed')
      throw refusal(
        'worker.operation.receipt.keyMismatch',
        'This instruction takes no idempotency key; look it up by dispatch tag.',
      );
    return {
      daemonEpoch: options.daemonEpoch(),
      receipt: options.receipts.lookup(
        context.caller.principalId,
        params.operation,
        'idempotencyKey' in params
          ? { idempotencyKey: params.idempotencyKey }
          : { dispatchId: params.dispatchId },
      ),
    };
  };
}

export function createWorkerOperationReceiptSeal(
  options: ReceiptOptions,
): (
  params: WorkerOperationReceiptSealParams,
  context: CanopyHandlerContext,
) => WorkerOperationReceiptGetResult {
  return (params, context) => {
    sealTargetFor(options.instructions, params.operation, context.caller);
    return {
      daemonEpoch: options.daemonEpoch(),
      receipt: options.receipts.seal(
        context.caller.principalId,
        params.operation,
        params.dispatchId,
      ),
    };
  };
}
