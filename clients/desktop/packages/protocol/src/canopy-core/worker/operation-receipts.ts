import { z } from 'zod';

import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../definitions';
import { OperationFailureSchema } from '../core/operation/schemas';
import {
  CanopyErrorPayloadSchema,
  CanopyJsonValueSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../errors';
const ID = z.string().min(1).max(512);
const OPERATION = z.string().min(1).max(256);

export const WorkerOperationReceiptGetParamsSchema = z.union([
  z.strictObject({ operation: OPERATION, idempotencyKey: ID }),
  z.strictObject({ operation: OPERATION, dispatchId: ID }),
]);

export type WorkerOperationReceiptGetParams = z.output<
  typeof WorkerOperationReceiptGetParamsSchema
>;

export const WorkerOperationReceiptSealParamsSchema = z.strictObject({
  operation: OPERATION,
  dispatchId: ID,
  expectedEpoch: ID,
});

export type WorkerOperationReceiptSealParams = z.output<
  typeof WorkerOperationReceiptSealParamsSchema
>;

export const WorkerOperationReceiptOutcomeSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('completed'),
      result: CanopyJsonValueSchema.optional(),
    }),
    z.strictObject({
      status: z.literal('failed'),
      error: OperationFailureSchema,
    }),
  ],
);

export const WorkerOperationReceiptSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('absent') }),
  z.strictObject({ state: z.literal('running') }),
  z.strictObject({ state: z.literal('forgotten') }),
  z.strictObject({
    state: z.literal('settled'),
    outcome: WorkerOperationReceiptOutcomeSchema,
  }),
]);

export type WorkerOperationReceipt = z.output<
  typeof WorkerOperationReceiptSchema
>;

export const WorkerOperationReceiptGetResultSchema = z.strictObject({
  daemonEpoch: ID,
  receipt: WorkerOperationReceiptSchema,
});

export type WorkerOperationReceiptGetResult = z.output<
  typeof WorkerOperationReceiptGetResultSchema
>;

export const WORKER_OPERATION_RECEIPT_ERROR_CODES = [
  'worker.operation.receipt.unknownOperation',
  'worker.operation.receipt.keyMismatch',
] as const;

export const WorkerOperationReceiptGetErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(WORKER_OPERATION_RECEIPT_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WORKER_OPERATION_RECEIPT_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('worker', {
    'worker.operation.receipt.get': defineCanopyQuery({
      plane: 'worker',
      domain: 'operation',
      version: 1,
      placement: 'worker-only',
      params: WorkerOperationReceiptGetParamsSchema,
      result: WorkerOperationReceiptGetResultSchema,
      error: WorkerOperationReceiptGetErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [],
    }),
  });

export const WORKER_OPERATION_RECEIPT_SEAL_ERROR_CODES = [
  'worker.operation.receipt.epochChanged',
] as const;

export const WorkerOperationReceiptSealErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(WORKER_OPERATION_RECEIPT_SEAL_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WORKER_OPERATION_RECEIPT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.operation.receipt.seal': defineCanopyInstruction({
      plane: 'worker',
      domain: 'operation',
      version: 1,
      placement: 'worker-only',
      params: WorkerOperationReceiptSealParamsSchema,
      result: WorkerOperationReceiptGetResultSchema,
      error: WorkerOperationReceiptSealErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [],
    }),
  });
