import { z } from 'zod';
import {
  WORKFLOW_WEBHOOK_LIMITS,
  workflowWebhookBindingConfigSchema,
  workflowWebhookCatalogResultSchema,
  workflowWebhookDestinationSchema,
  workflowWebhookInputDefSchema,
  workflowWebhookOutputMappingSchema,
  workflowWebhookQueuePolicySchema,
  workflowWebhookWorkflowRefSchema,
  WORKFLOW_WEBHOOK_RUN_STATES,
  WORKFLOW_WEBHOOK_PUBLISH_REFUSALS,
} from '../workflow-webhooks/index';
import {
  webhookTokenComputerSchema,
  WEBHOOK_TOKEN_NAME_MAX,
  WEBHOOK_TOKEN_PREFIX,
} from './account-webhook-tokens';

export const ACCOUNT_WORKFLOW_WEBHOOKS_PATH =
  '/api/v1/settings/workflow-webhooks';

export function accountWorkflowWebhookPath(bindingId: string): string {
  return `${ACCOUNT_WORKFLOW_WEBHOOKS_PATH}/${encodeURIComponent(bindingId)}`;
}

export const ACCOUNT_WORKFLOW_WEBHOOKS_CATALOG_PATH = `${ACCOUNT_WORKFLOW_WEBHOOKS_PATH}/catalog`;

export function accountWorkflowWebhookTokensPath(bindingId: string): string {
  return `${accountWorkflowWebhookPath(bindingId)}/tokens`;
}

export function accountWorkflowWebhookDisablePath(bindingId: string): string {
  return `${accountWorkflowWebhookPath(bindingId)}/disable`;
}

export const WORKFLOW_WEBHOOK_BINDING_STATES = [
  'pending',
  'enabled',
  'needs_review',
  'disabled',
] as const;
export type WorkflowWebhookBindingState =
  (typeof WORKFLOW_WEBHOOK_BINDING_STATES)[number];

export const workflowWebhookTokenSchema = z.looseObject({
  tokenId: z.string().min(1),
  name: z.string().min(1),
  lastUsedAt: z.string().min(1).nullable(),
  createdAt: z.string().min(1),
});
export type WorkflowWebhookToken = z.infer<typeof workflowWebhookTokenSchema>;

export const workflowWebhookRecentRunSchema = z.looseObject({
  runId: z.string().min(1),
  status: z.enum(WORKFLOW_WEBHOOK_RUN_STATES),
  createdAt: z.string().min(1),
  executionId: z.string().min(1).nullable(),
  projectId: z.string().min(1).nullable(),
  worktreeId: z.string().min(1).nullable(),
});
export type WorkflowWebhookRecentRun = z.infer<
  typeof workflowWebhookRecentRunSchema
>;

export const workflowWebhookBindingViewSchema = z.looseObject({
  bindingId: z.string().min(1),
  name: z.string().min(1),
  state: z.enum(WORKFLOW_WEBHOOK_BINDING_STATES),
  computer: webhookTokenComputerSchema,
  workflow: z.looseObject({
    ref: workflowWebhookWorkflowRefSchema,
    key: z.string().min(1),
    name: z.string(),
  }),
  destination: z.looseObject({
    value: workflowWebhookDestinationSchema,
    label: z.string(),
  }),
  revision: z.string().nullable(),
  definitionRevision: z.string().nullable(),
  currentDefinitionRevision: z.string().nullable(),
  exposedInputs: z.record(z.string(), workflowWebhookInputDefSchema),
  fixedInputNames: z.array(z.string()),
  outputs: workflowWebhookOutputMappingSchema,
  queue: workflowWebhookQueuePolicySchema,
  tokens: z.array(workflowWebhookTokenSchema),
  recentRuns: z.array(workflowWebhookRecentRunSchema),
  publicationError: z.string().nullable(),
  publicationKey: z.string().min(1),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type WorkflowWebhookBindingView = z.infer<
  typeof workflowWebhookBindingViewSchema
>;

export const accountWorkflowWebhooksSchema = z.looseObject({
  available: z.boolean(),
  bindings: z.array(workflowWebhookBindingViewSchema),
  computers: z.array(webhookTokenComputerSchema),
});
export type AccountWorkflowWebhooks = z.infer<
  typeof accountWorkflowWebhooksSchema
>;

export const accountWorkflowWebhooksReadInputSchema = z.strictObject({
  workflowKey: z.string().min(1).max(1_024).optional(),
});

export const accountWorkflowWebhookCatalogInputSchema = z.strictObject({
  remoteId: z.string().min(1).max(128),
});

export const WORKFLOW_WEBHOOK_COMPUTER_REFUSALS = [
  'computer_not_paired',
  'computer_offline',
  'computer_unsupported',
  'computer_unreachable',
  'not_available',
] as const;
export type WorkflowWebhookComputerRefusal =
  (typeof WORKFLOW_WEBHOOK_COMPUTER_REFUSALS)[number];

export const accountWorkflowWebhookCatalogResultSchema = z.discriminatedUnion(
  'ok',
  [
    z.looseObject({
      ok: z.literal(true),
      catalog: workflowWebhookCatalogResultSchema,
    }),
    z.looseObject({
      ok: z.literal(false),
      reason: z.enum(WORKFLOW_WEBHOOK_COMPUTER_REFUSALS),
    }),
  ],
);
export type AccountWorkflowWebhookCatalogResult = z.infer<
  typeof accountWorkflowWebhookCatalogResultSchema
>;

export const accountWorkflowWebhookPublishInputSchema = z.strictObject({
  publicationKey: z.string().uuid(),
  bindingId: z.string().uuid().optional(),
  remoteId: z.string().min(1).max(128),
  definitionRevision: z.string().min(16).max(64),
  config: workflowWebhookBindingConfigSchema,
  retainedFixed: z
    .array(z.string().min(1).max(128))
    .max(WORKFLOW_WEBHOOK_LIMITS.maxInputs),
  consent: z.literal(true),
});
export type AccountWorkflowWebhookPublishInput = z.infer<
  typeof accountWorkflowWebhookPublishInputSchema
>;

export const accountWorkflowWebhookPublishResultSchema = z.discriminatedUnion(
  'ok',
  [
    z.looseObject({
      ok: z.literal(true),
      binding: workflowWebhookBindingViewSchema,
    }),
    z.looseObject({
      ok: z.literal(false),
      reason: z.enum([
        ...WORKFLOW_WEBHOOK_PUBLISH_REFUSALS,
        ...WORKFLOW_WEBHOOK_COMPUTER_REFUSALS,
        'too_many_bindings',
        'binding_not_found',
        'binding_disabled',
        'publication_in_progress',
      ]),
      message: z.string(),
      bindingId: z.string().nullable(),
    }),
  ],
);
export type AccountWorkflowWebhookPublishResult = z.infer<
  typeof accountWorkflowWebhookPublishResultSchema
>;

export const accountWorkflowWebhookBindingInputSchema = z.strictObject({
  bindingId: z.string().uuid(),
});

export const accountWorkflowWebhookDisableResultSchema = z.looseObject({
  binding: workflowWebhookBindingViewSchema,
});

export const accountWorkflowWebhookTokenCreateInputSchema = z.strictObject({
  bindingId: z.string().uuid(),
  name: z.string().trim().min(1).max(WEBHOOK_TOKEN_NAME_MAX),
});

export const accountWorkflowWebhookTokenCreateResultSchema =
  z.discriminatedUnion('ok', [
    z.looseObject({
      ok: z.literal(true),
      token: workflowWebhookTokenSchema,
      secret: z.string().startsWith(WEBHOOK_TOKEN_PREFIX),
    }),
    z.looseObject({
      ok: z.literal(false),
      reason: z.enum([
        'binding_not_found',
        'binding_not_enabled',
        'too_many_tokens',
      ]),
    }),
  ]);
export type AccountWorkflowWebhookTokenCreateResult = z.infer<
  typeof accountWorkflowWebhookTokenCreateResultSchema
>;
