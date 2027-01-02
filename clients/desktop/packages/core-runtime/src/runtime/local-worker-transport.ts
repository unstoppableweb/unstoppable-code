import type {
  CanopyCallerDescriptor,
  CanopyInstructionDefinitionMap,
  CanopyRequestMetadata,
} from '@canopy/protocol/canopy-core';

import type { CanopyDispatcher } from './types';
import type {
  WorkerExecutorReceipt,
  WorkerExecutorReceipts,
} from './worker-executor-receipts';

export interface LocalWorkerTransport {
  readonly instructions: CanopyInstructionDefinitionMap;
  instruction(
    name: string,
    params: unknown,
    options: { metadata?: CanopyRequestMetadata; signal?: AbortSignal },
  ): Promise<unknown>;
  receipt(
    operation: string,
    idempotencyKey: string,
  ): Promise<WorkerExecutorReceipt | null>;
  releaseReceipt(operation: string, idempotencyKey: string): void;
}

export function createDirectLocalWorkerTransport(options: {
  dispatcher: Pick<CanopyDispatcher, 'instruction'>;
  instructions: CanopyInstructionDefinitionMap;
  caller: CanopyCallerDescriptor;
  receipts: WorkerExecutorReceipts;
}): LocalWorkerTransport {
  const { dispatcher, caller, receipts } = options;
  return {
    instructions: options.instructions,
    instruction: (name, params, { metadata, signal }) =>
      dispatcher.instruction(name, params, { caller, metadata, signal }),
    receipt: (operation, idempotencyKey) =>
      receipts.settled(caller.principalId, operation, idempotencyKey),
    releaseReceipt: (operation, idempotencyKey): void =>
      receipts.release(caller.principalId, operation, idempotencyKey),
  };
}
