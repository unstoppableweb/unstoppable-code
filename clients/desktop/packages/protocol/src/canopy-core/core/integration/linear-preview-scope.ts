import { z } from 'zod';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import { CORE_INTEGRATION_CONNECTIONS_PEER_GRANT } from './operations';

export const CoreIntegrationLinearPreviewScopeParamsSchema = z.strictObject({});

export const CoreIntegrationLinearPreviewScopeResultSchema = z.strictObject({
  scope: z.string().min(1).max(128).nullable(),
});

export const CORE_INTEGRATION_LINEAR_PREVIEW_SCOPE_ERROR_CODES = [
  'core.integration.linear.credentialStale',
] as const;

export type CoreIntegrationLinearPreviewScopeParams = z.output<
  typeof CoreIntegrationLinearPreviewScopeParamsSchema
>;
export type CoreIntegrationLinearPreviewScopeResult = z.output<
  typeof CoreIntegrationLinearPreviewScopeResultSchema
>;
export type CoreIntegrationLinearPreviewScopeErrorCode =
  (typeof CORE_INTEGRATION_LINEAR_PREVIEW_SCOPE_ERROR_CODES)[number];

export const CORE_INTEGRATION_LINEAR_PREVIEW_SCOPE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.integration.linear.preview.scope': defineCanopyQuery({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreIntegrationLinearPreviewScopeParamsSchema,
      result: CoreIntegrationLinearPreviewScopeResultSchema,
      error: inherentOperationErrorSchema(
        CORE_INTEGRATION_LINEAR_PREVIEW_SCOPE_ERROR_CODES,
      ),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_CONNECTIONS_PEER_GRANT],
    }),
  });
