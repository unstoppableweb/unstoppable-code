import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { keyedOperationErrorSchema } from '../shared';

export const CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_GRANT =
  'core.integration.linear.issues.search' as const;

export const CoreIntegrationLinearIssueAttachmentSchema = z.strictObject({
  url: z.string().max(4_096),
  source: z.string().max(512).nullable().optional(),
  title: z.string().max(2_048).nullable().optional(),
});

export const CoreIntegrationLinearIssueSearchItemSchema = z.strictObject({
  id: z.string().min(1).max(64),
  identifier: z.string().min(1).max(64),
  title: z.string().max(16_384),
  description: z.string().max(1_048_576).nullable(),
  url: z.string().max(4_096),
  priority: z.number(),
  priorityLabel: z.string().max(256),
  branchName: z.string().max(1_024),
  attachments: z
    .array(CoreIntegrationLinearIssueAttachmentSchema)
    .max(50)
    .optional(),
  attachmentsComplete: z.boolean().optional(),
});

export const CoreIntegrationLinearIssuesSearchResultSchema = z.strictObject({
  issues: z.array(CoreIntegrationLinearIssueSearchItemSchema).max(20),
});

export const CoreIntegrationLinearCredentialCheckParamsSchema = z.strictObject({
  expectedEndpoint: z.string().url().max(2_048).optional(),
  requireGuardedEgress: z.boolean().optional(),
});

export const CoreIntegrationLinearCredentialCheckResultSchema =
  z.discriminatedUnion('valid', [
    z.strictObject({
      valid: z.literal(true),
      displayName: z.string().min(1).max(512).optional(),
    }),
    z.strictObject({
      valid: z.literal(false),
      errorKind: z.enum(['unauthorized', 'unreachable', 'invalid', 'absent']),
    }),
  ]);

export const CoreIntegrationLinearCredentialPresenceResultSchema =
  z.strictObject({
    state: z.enum(['stored', 'absent', 'unreadable']),
    custody: z.literal('owned').optional(),
  });
export type CoreIntegrationLinearCredentialPresenceResult = z.output<
  typeof CoreIntegrationLinearCredentialPresenceResultSchema
>;

export type CoreIntegrationLinearCredentialCheckParams = z.output<
  typeof CoreIntegrationLinearCredentialCheckParamsSchema
>;
export type CoreIntegrationLinearCredentialCheckResult = z.output<
  typeof CoreIntegrationLinearCredentialCheckResultSchema
>;

export type CoreIntegrationLinearIssueAttachment = z.output<
  typeof CoreIntegrationLinearIssueAttachmentSchema
>;
export type CoreIntegrationLinearIssueSearchItem = z.output<
  typeof CoreIntegrationLinearIssueSearchItemSchema
>;
export type CoreIntegrationLinearIssuesSearchResult = z.output<
  typeof CoreIntegrationLinearIssuesSearchResultSchema
>;

export const LINEAR_CREDENTIAL_WRITE_GRANT =
  'core.integration.linear.credential.write' as const;
export const CoreIntegrationLinearCredentialSaveParamsSchema = z.strictObject({
  secret: z.string().max(16384).meta({ writeOnly: true }),
});
export const CoreIntegrationLinearCredentialSaveResultSchema = z.strictObject({
  configured: z.boolean(),
});
export const CORE_INTEGRATION_LINEAR_CREDENTIAL_SAVE_INSTRUCTIONS =
  defineCanopyInstructionRegistry('core', {
    'core.integration.linear.credential.save': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreIntegrationLinearCredentialSaveParamsSchema,
      result: CoreIntegrationLinearCredentialSaveResultSchema,
      error: keyedOperationErrorSchema([
        'core.integration.credential.storageUnavailable',
        'core.integration.credential.writeFailed',
        'core.integration.credential.removeFailed',
      ] as const),
      idempotency: 'keyed',
      requiredGrants: [LINEAR_CREDENTIAL_WRITE_GRANT],
    }),
  });
