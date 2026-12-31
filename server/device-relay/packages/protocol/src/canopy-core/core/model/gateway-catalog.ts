import { z } from 'zod';
import {
  isAiGatewayModelCatalogResponse,
  type AiGatewayModelCatalogResponse,
} from '../../../ai-gateway-models';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

export const CORE_MODEL_GATEWAY_CATALOG_GRANT =
  'core.model.gatewayCatalog' as const;

export const CoreModelGatewayCatalogResponseSchema =
  z.custom<AiGatewayModelCatalogResponse>(
    (value) => isAiGatewayModelCatalogResponse(value),
    'Expected an AI Gateway model catalog.',
  );

export const CoreModelGatewayCatalogStatusSchema = z.enum([
  'unconfigured',
  'loading',
  'ready',
  'failed',
]);
export type CoreModelGatewayCatalogStatus = z.output<
  typeof CoreModelGatewayCatalogStatusSchema
>;

export const CoreModelGatewayCatalogSourceSchema = z.strictObject({
  serverOrigin: z.string().min(1).max(2048),
  brandApiNamespace: z.string().min(1).max(64),
});
export type CoreModelGatewayCatalogSource = z.output<
  typeof CoreModelGatewayCatalogSourceSchema
>;

export const CoreModelGatewayCatalogStateSchema = z.strictObject({
  instance: z.string().min(1).max(128),
  source: CoreModelGatewayCatalogSourceSchema.nullable(),
  revision: z.number().int().nonnegative(),
  status: CoreModelGatewayCatalogStatusSchema,
  catalogRevision: z.number().int().nonnegative(),
  catalog: CoreModelGatewayCatalogResponseSchema.nullable(),
});
export type CoreModelGatewayCatalogState = z.output<
  typeof CoreModelGatewayCatalogStateSchema
>;

export const CoreModelGatewayCatalogRetryResultSchema =
  CoreModelGatewayCatalogStateSchema.omit({ catalog: true });
export type CoreModelGatewayCatalogRetryResult = z.output<
  typeof CoreModelGatewayCatalogRetryResultSchema
>;

const gatewayCatalogError = inherentOperationErrorSchema([
  'core.model.gatewayCatalog.failed',
]);

export const CORE_MODEL_GATEWAY_CATALOG_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.model.gatewayCatalog.get': defineCanopyQuery({
      plane: 'core',
      domain: 'model',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_MODEL_GATEWAY_CATALOG_GRANT],
      params: z.strictObject({
        expectedSource: CoreModelGatewayCatalogSourceSchema.nullable(),
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: CoreModelGatewayCatalogStateSchema,
      error: gatewayCatalogError,
    }),
  });

export const CORE_MODEL_GATEWAY_CATALOG_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.model.gatewayCatalog.retry': defineCanopyInstruction({
      plane: 'core',
      domain: 'model',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_MODEL_GATEWAY_CATALOG_GRANT],
      params: z.strictObject({
        expectedSource: CoreModelGatewayCatalogSourceSchema.nullable(),
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: CoreModelGatewayCatalogRetryResultSchema,
      error: gatewayCatalogError,
    }),
  });

export const CoreModelGatewayCatalogEventsParamsSchema = z.strictObject({
  expectedSource: CoreModelGatewayCatalogSourceSchema.nullable(),
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});
export const CoreModelGatewayCatalogEventsOpenResultSchema = z.strictObject({
  subscriptionId: z.string().min(1).max(512),
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});
export const CoreModelGatewayCatalogEventsEndSchema =
  CanopyStreamEndSchema.extend({
    error: gatewayCatalogError.nullable(),
  });

export const CORE_MODEL_GATEWAY_CATALOG_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.model.gatewayCatalog.events': defineCanopyStream({
      plane: 'core',
      domain: 'model',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_MODEL_GATEWAY_CATALOG_GRANT],
      idempotency: 'inherent',
      params: CoreModelGatewayCatalogEventsParamsSchema,
      openResult: CoreModelGatewayCatalogEventsOpenResultSchema,
      item: CoreModelGatewayCatalogStateSchema,
      end: CoreModelGatewayCatalogEventsEndSchema,
      error: gatewayCatalogError,
    }),
  });

export const CORE_MODEL_GATEWAY_CATALOG_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_MODEL_GATEWAY_CATALOG_QUERY_DEFINITIONS),
  ...Object.keys(CORE_MODEL_GATEWAY_CATALOG_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_MODEL_GATEWAY_CATALOG_STREAM_DEFINITIONS),
];
