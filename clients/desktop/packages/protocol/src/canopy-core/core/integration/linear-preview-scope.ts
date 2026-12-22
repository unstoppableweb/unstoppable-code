import { z } from 'zod';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import { CORE_INTEGRATION_CONNECTIONS_PEER_GRANT } from './operations';

/*
 * CAN-9912 L6 row 102: `reference-preview:linear-scope` served by core-daemon
 * from the same Linear reference-preview reader that serves
 * `core.integration.resource.get` and `.resource.list`, so all three share the
 * daemon's Linear vault copy, Canopy account identity and revocation hold-back
 * window. Restricted to the launching desktop's proven peer
 * (`CORE_INTEGRATION_CONNECTIONS_PEER_GRANT`, `peer && window === null`).
 */

export const CoreIntegrationLinearPreviewScopeParamsSchema = z.strictObject({});

export const CoreIntegrationLinearPreviewScopeResultSchema = z.strictObject({
  scope: z.string().min(1).max(128).nullable(),
});

/** Stale is an error, not a result, so mirror-custody desktop seeds once and retries. */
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
