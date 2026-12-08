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

/**
 * Settings → Connections → Webhooks → Workflow webhooks, and the workflow
 * Library's Trigger tab: the person's workflow bindings, their tokens and
 * the setup that enables them. Both entry points use these operations
 * through one shared dialog and controller.
 *
 * Configuration is always the signed-in person's own action. The hosted
 * service relays a reviewed configuration to the selected computer, whose
 * core validates and records it; nothing here is reachable with a webhook
 * token, and agents can't call it (agent action census: `not-agent`).
 */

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

/** Where a binding stands. */
export const WORKFLOW_WEBHOOK_BINDING_STATES = [
  /** Setup started; the computer hasn't recorded the revision yet. */
  'pending',
  'enabled',
  /** The workflow changed since its review: new requests can't run. */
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

/**
 * One binding as both entry points show it. The configuration is the
 * hosted projection: fixed input names, never their values, which stay on
 * the computer.
 */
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
  /** Recorded configuration revision; null while pending. */
  revision: z.string().nullable(),
  /** The definition revision the person reviewed. */
  definitionRevision: z.string().nullable(),
  /** The workflow's current revision on the computer, when it differs. */
  currentDefinitionRevision: z.string().nullable(),
  exposedInputs: z.record(z.string(), workflowWebhookInputDefSchema),
  fixedInputNames: z.array(z.string()),
  outputs: workflowWebhookOutputMappingSchema,
  queue: workflowWebhookQueuePolicySchema,
  tokens: z.array(workflowWebhookTokenSchema),
  recentRuns: z.array(workflowWebhookRecentRunSchema),
  /** The last publication failure, while pending. */
  publicationError: z.string().nullable(),
  publicationKey: z.string().min(1),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type WorkflowWebhookBindingView = z.infer<
  typeof workflowWebhookBindingViewSchema
>;

export const accountWorkflowWebhooksSchema = z.looseObject({
  /** Whether workflow webhooks are offered to this account at all. */
  available: z.boolean(),
  /** Newest first. */
  bindings: z.array(workflowWebhookBindingViewSchema),
  /** Computers paired for agents a binding may run on. */
  computers: z.array(webhookTokenComputerSchema),
});
export type AccountWorkflowWebhooks = z.infer<
  typeof accountWorkflowWebhooksSchema
>;

export const accountWorkflowWebhooksReadInputSchema = z.strictObject({
  /** Only bindings for this exact workflow identity (the Trigger tab). */
  workflowKey: z.string().min(1).max(1_024).optional(),
});

export const accountWorkflowWebhookCatalogInputSchema = z.strictObject({
  remoteId: z.string().min(1).max(128),
});

export const WORKFLOW_WEBHOOK_COMPUTER_REFUSALS = [
  'computer_not_paired',
  'computer_offline',
  /** The computer's app predates workflow webhooks. */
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

/**
 * Enable a new binding or approve a new revision of one. `publicationKey`
 * is chosen when setup opens and reused by every retry, so an interrupted
 * setup completes the same binding instead of creating another. `consent`
 * is the person's explicit grant to run the reviewed workflow automatically.
 */
export const accountWorkflowWebhookPublishInputSchema = z.strictObject({
  publicationKey: z.string().uuid(),
  /** Present when refreshing an existing binding's revision. */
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
        /** Disabled while this change was saving; it stays off. */
        'binding_disabled',
        /** Another change to this binding is saving now. */
        'publication_in_progress',
      ]),
      message: z.string(),
      /** The pending binding, so a retry and the list show it. */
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
