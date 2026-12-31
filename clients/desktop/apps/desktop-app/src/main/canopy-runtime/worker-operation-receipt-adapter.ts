import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';

function refuseReceiptOperation(): never {
  throw new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Receipt lookups are served by the background service only.',
    retry: { kind: 'never' },
  });
}

export const workerOperationReceiptAdapter = {
  queries: {
    'worker.operation.receipt.get': refuseReceiptOperation,
  },
  instructions: {
    'worker.operation.receipt.seal': refuseReceiptOperation,
  },
} as const;
