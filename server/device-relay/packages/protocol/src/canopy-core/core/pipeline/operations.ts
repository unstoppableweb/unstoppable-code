import { z } from 'zod';

import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import {
  PipelineDefinitionDeleteParamsSchema,
  PipelineDefinitionDeleteResultSchema,
  PipelineDefinitionDuplicateParamsSchema,
  PipelineDefinitionDuplicateResultSchema,
  PipelineDefinitionImportParamsSchema,
  PipelineDefinitionImportResultSchema,
  PipelineDefinitionReceiptGetParamsSchema,
  PipelineDefinitionReceiptGetResultSchema,
  PipelineDefinitionMetadataReadParamsSchema,
  PipelineDefinitionMetadataReadResultSchema,
  PipelineDefinitionMetadataUpdateParamsSchema,
  PipelineDefinitionMetadataUpdateResultSchema,
  PipelineDefinitionReceiptRecordRecoveredParamsSchema,
  PipelineDefinitionReceiptRecordRecoveredResultSchema,
  PipelineDefinitionReceiptUnpinParamsSchema,
  PipelineDefinitionReceiptUnpinResultSchema,
  PipelineDefinitionRemoteClearParamsSchema,
  PipelineDefinitionRemoteClearResultSchema,
  PipelineDefinitionRemoteSetParamsSchema,
  PipelineDefinitionRemoteSetResultSchema,
  PipelineDefinitionSetEnabledParamsSchema,
  PipelineDefinitionSetEnabledResultSchema,
  PipelineDefinitionUpsertParamsSchema,
  PipelineDefinitionUpsertResultSchema,
  PipelineDefinitionGetParamsSchema,
  PipelineDefinitionGetResultSchema,
  PipelineDefinitionListParamsSchema,
  PipelineDefinitionListResultSchema,
  PipelineDefinitionValidateParamsSchema,
  PipelineDefinitionValidateResultSchema,
} from './schemas';

export const PIPELINE_GRANTS = {
  read: 'core.pipeline.read',
  write: 'core.pipeline.write',
  ownerRead: 'core.pipeline.ownerRead',
  ownerImport: 'core.pipeline.ownerImport',
} as const;

export const PIPELINE_DEFINITION_IMPORT_GRANTS = [
  PIPELINE_GRANTS.ownerImport,
] as const;

export const PIPELINE_DEFINITION_RECEIPT_GRANTS = [
  PIPELINE_GRANTS.ownerImport,
] as const;

export const PIPELINE_DEFINITION_QUERY_ERROR_CODES = [
  'core.pipeline.definitionNotFound',
  'core.pipeline.definitionUnreadable',
  'core.pipeline.sourceUnavailable',
  'core.pipeline.scopeInvalid',
  'core.pipeline.contextMismatch',
  'core.pipeline.targetUnavailable',
] as const;

export type PipelineDefinitionQueryErrorCode =
  (typeof PIPELINE_DEFINITION_QUERY_ERROR_CODES)[number];

export const PIPELINE_DEFINITION_INSTRUCTION_ERROR_CODES = [
  ...PIPELINE_DEFINITION_QUERY_ERROR_CODES,
  'core.pipeline.definitionInvalid',
  'core.pipeline.definitionReadOnly',
  'core.pipeline.revisionConflict',
  'core.pipeline.ownerUnavailable',
] as const;

export type PipelineDefinitionInstructionErrorCode =
  (typeof PIPELINE_DEFINITION_INSTRUCTION_ERROR_CODES)[number];

export const PIPELINE_DEFINITION_IMPORT_ERROR_CODES = [
  ...PIPELINE_DEFINITION_INSTRUCTION_ERROR_CODES,
  'core.pipeline.remoteNotFound',
  'core.pipeline.remoteVersionConflict',
] as const;

export type PipelineDefinitionImportErrorCode =
  (typeof PIPELINE_DEFINITION_IMPORT_ERROR_CODES)[number];

export const PIPELINE_DEFINITION_DIAGNOSTIC_CODES = {
  parseFailed: 'core.pipeline.parseFailed',
  definitionInvalid: 'core.pipeline.definitionInvalid',
} as const;

export const PipelineDefinitionQueryErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(PIPELINE_DEFINITION_QUERY_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const PipelineDefinitionInstructionErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(PIPELINE_DEFINITION_INSTRUCTION_ERROR_CODES).optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export const PipelineDefinitionImportErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(PIPELINE_DEFINITION_IMPORT_ERROR_CODES).optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export const PIPELINE_DEFINITION_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.pipeline.definition.list': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelineDefinitionListParamsSchema,
      result: PipelineDefinitionListResultSchema,
      error: PipelineDefinitionQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_GRANTS.read],
    }),
    'core.pipeline.definition.get': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelineDefinitionGetParamsSchema,
      result: PipelineDefinitionGetResultSchema,
      error: PipelineDefinitionQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_GRANTS.read],
    }),
    'core.pipeline.definition.validate': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelineDefinitionValidateParamsSchema,
      result: PipelineDefinitionValidateResultSchema,
      error: PipelineDefinitionQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_GRANTS.read],
    }),
    'core.pipeline.definition.receipt.get': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelineDefinitionReceiptGetParamsSchema,
      result: PipelineDefinitionReceiptGetResultSchema,
      error: PipelineDefinitionQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [...PIPELINE_DEFINITION_RECEIPT_GRANTS],
    }),
    'core.pipeline.definition.metadata.read': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelineDefinitionMetadataReadParamsSchema,
      result: PipelineDefinitionMetadataReadResultSchema,
      error: PipelineDefinitionQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [...PIPELINE_DEFINITION_RECEIPT_GRANTS],
    }),
  },
);

export const PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.pipeline.definition.upsert': defineCanopyInstruction({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelineDefinitionUpsertParamsSchema,
      result: PipelineDefinitionUpsertResultSchema,
      error: PipelineDefinitionInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PIPELINE_GRANTS.write],
    }),
    'core.pipeline.definition.delete': defineCanopyInstruction({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelineDefinitionDeleteParamsSchema,
      result: PipelineDefinitionDeleteResultSchema,
      error: PipelineDefinitionInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PIPELINE_GRANTS.write],
    }),
    'core.pipeline.definition.duplicate': defineCanopyInstruction({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelineDefinitionDuplicateParamsSchema,
      result: PipelineDefinitionDuplicateResultSchema,
      error: PipelineDefinitionInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PIPELINE_GRANTS.write],
    }),
    'core.pipeline.definition.import': defineCanopyInstruction({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelineDefinitionImportParamsSchema,
      result: PipelineDefinitionImportResultSchema,
      error: PipelineDefinitionImportErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [...PIPELINE_DEFINITION_IMPORT_GRANTS],
    }),
    'core.pipeline.definition.receipt.unpin': defineCanopyInstruction({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelineDefinitionReceiptUnpinParamsSchema,
      result: PipelineDefinitionReceiptUnpinResultSchema,
      error: PipelineDefinitionInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [...PIPELINE_DEFINITION_RECEIPT_GRANTS],
    }),
    'core.pipeline.definition.receipt.recordRecovered': defineCanopyInstruction(
      {
        plane: 'core',
        domain: 'pipeline',
        version: 1,
        placement: 'core-only',
        params: PipelineDefinitionReceiptRecordRecoveredParamsSchema,
        result: PipelineDefinitionReceiptRecordRecoveredResultSchema,
        error: PipelineDefinitionInstructionErrorSchema,
        idempotency: 'keyed',
        requiredGrants: [...PIPELINE_DEFINITION_RECEIPT_GRANTS],
      },
    ),
    'core.pipeline.definition.metadata.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelineDefinitionMetadataUpdateParamsSchema,
      result: PipelineDefinitionMetadataUpdateResultSchema,
      error: PipelineDefinitionInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [...PIPELINE_DEFINITION_RECEIPT_GRANTS],
    }),
    'core.pipeline.definition.setEnabled': defineCanopyInstruction({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelineDefinitionSetEnabledParamsSchema,
      result: PipelineDefinitionSetEnabledResultSchema,
      error: PipelineDefinitionInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PIPELINE_GRANTS.write],
    }),
    'core.pipeline.definition.remote.set': defineCanopyInstruction({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelineDefinitionRemoteSetParamsSchema,
      result: PipelineDefinitionRemoteSetResultSchema,
      error: PipelineDefinitionInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PIPELINE_GRANTS.write],
    }),
    'core.pipeline.definition.remote.clear': defineCanopyInstruction({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelineDefinitionRemoteClearParamsSchema,
      result: PipelineDefinitionRemoteClearResultSchema,
      error: PipelineDefinitionInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PIPELINE_GRANTS.write],
    }),
  });
