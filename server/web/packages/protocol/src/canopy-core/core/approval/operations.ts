import { z } from 'zod';

import type { ApprovalRequestDetails } from '../../approval-prompt';
import {
  CanopyRequestMetadataSchema,
  CanopyWorkspaceScopeSchema,
} from '../../common';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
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

const id = z.string().min(1).max(512);
const timestamp = z.iso.datetime({ offset: true });
const revision = z.number().int().min(0);

export const CORE_APPROVAL_REQUEST_STATES = [
  'pending',
  'allowed',
  'denied',
  'cancelled',
  'expired',
] as const;

export const CoreApprovalTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('command'),
    executable: z.string().min(1).max(4096),
    args: z.array(z.string().max(16384)),
    cwdRootId: id,
    cwdRelativePath: z.string().max(4096),
  }),
  z.strictObject({
    kind: z.literal('filesystem'),
    action: z.enum(['read', 'write', 'delete', 'move']),
    rootId: id,
    relativePath: z.string().max(4096),
  }),
  z.strictObject({
    kind: z.literal('network'),
    protocol: z.enum(['http', 'https', 'tcp']),
    host: z.string().min(1).max(253),
    port: z.number().int().min(1).max(65535),
  }),
  z.strictObject({
    kind: z.literal('mcp'),
    serverId: id,
    toolName: z.string().min(1).max(256),
  }),
  z.strictObject({
    kind: z.literal('tool'),
    toolName: z.string().min(1).max(256),
    providerId: id.nullable(),
  }),
]);

export const CoreApprovalRuleSchema = z.strictObject({
  ruleId: id,
  effect: z.enum(['allow', 'deny']),
  scope: z.enum(['once', 'session', 'project', 'global']),
  target: CoreApprovalTargetSchema,
  sessionId: id.nullable(),
  workspaceId: id.nullable(),
  maxUses: z.number().int().min(1).nullable(),
  expiresAt: timestamp.nullable(),
  source: z.enum(['user', 'organization_policy', 'canopy_json']),
  createdAt: timestamp,
  revision,
});

export const CoreApprovalRequestSchema = z.strictObject({
  requestId: id,
  sessionId: id,
  chatId: id.nullable(),
  turnId: id.nullable(),
  target: CoreApprovalTargetSchema,
  explanation: z.string().max(4096),
  policyRevision: revision,
  state: z.enum(CORE_APPROVAL_REQUEST_STATES),
  requestedAt: timestamp,
  expiresAt: timestamp,
  subagentId: id.nullable(),
  suggestedRule: CoreApprovalRuleSchema.nullable(),
});
export type CoreApprovalRequest = z.output<typeof CoreApprovalRequestSchema>;

export const CORE_APPROVAL_REQUEST_LIST_SCHEMA_REVISION = 2;

export const CORE_APPROVAL_REQUEST_LIST_DEFERRED_REVISION = 3;

export const CORE_APPROVAL_REQUEST_LIST_GRANT_OFFER_REVISION = 4;
export const CORE_APPROVAL_REQUEST_EVENTS_GRANT_OFFER_REVISION = 2;
export const CORE_APPROVAL_REQUEST_RESPOND_GRANT_OFFER_REVISION = 2;

export const CoreApprovalNegotiatedRequestSchema =
  CoreApprovalRequestSchema.extend({ expiresAt: timestamp.nullable() });
export type CoreApprovalNegotiatedRequest = z.output<
  typeof CoreApprovalNegotiatedRequestSchema
>;

export const CoreApprovalSecretInputSchema = z.strictObject({
  kind: z.literal('secret-input'),
  secrets: z
    .array(
      z.strictObject({
        name: z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/),
        label: z.string().min(1).max(256),
      }),
    )
    .min(1)
    .max(32),
  reason: z.string().max(4096).nullable(),
});

const text = z.string().max(8 * 1024 * 1024);
const reason = { reason: text.optional() };
const fileChange = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('edit'),
    oldText: text,
    newText: text,
    replaceAll: z.boolean().optional(),
    truncated: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('write'),
    content: text,
    truncated: z.boolean().optional(),
  }),
]);
const origins = { origin: text, topOrigin: text.optional() };

export const CoreApprovalRequestDetailsSchema: z.ZodType<ApprovalRequestDetails> =
  z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('command'),
      command: text,
      cwd: text.optional(),
      ...reason,
    }),
    z.object({
      kind: z.literal('file-write'),
      path: text.optional(),
      displayPath: text.optional(),
      change: fileChange.optional(),
      itemId: text.optional(),
      ...reason,
    }),
    z.object({
      kind: z.literal('mcp'),
      server: text,
      tool: text,
      paramsDisplay: text.optional(),
      connector: text.optional(),
      account: text.optional(),
      ...reason,
    }),
    z.object({ kind: z.literal('network'), host: text, ...reason }),
    z.object({
      kind: z.literal('tool'),
      toolName: text,
      path: text.optional(),
      displayPath: text.optional(),
      inputSummary: text.optional(),
      presentation: z.literal('app-action').optional(),
      facts: z
        .array(z.strictObject({ label: text, value: text }))
        .max(10)
        .optional(),
      ...reason,
    }),
    z.object({
      kind: z.literal('browser-upload'),
      ...origins,
      files: z.array(
        z.object({ displayPath: text, sizeBytes: z.number().int().min(0) }),
      ),
      ...reason,
    }),
    z.object({
      kind: z.literal('browser-file-request'),
      ...origins,
      purpose: text.optional(),
      multiple: z.boolean(),
    }),
    z.object({
      kind: z.literal('agent-secret-use'),
      tool: z.enum(['RunWithSecrets', 'WriteSecretsFile']),
      command: text.optional(),
      cwd: text.optional(),
      path: text.optional(),
      secretNames: z.array(text),
    }),
  ]);

const relativePattern = z
  .string()
  .min(1)
  .max(4096)
  .regex(
    // eslint-disable-next-line no-control-regex -- the pattern refuses them.
    /^(?![\\/~])(?![A-Za-z]:)(?!(?:[\s\S]*[\\/])?\.\.(?:[\\/]|$))[^\u0000-\u001f\u007f\u2028\u2029]+$/,
  );

const rootPattern = z.strictObject({ rootId: id, relativePattern });

export const CoreApprovalRuleTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('command'),
    pattern: z.string().min(1).max(4096),
  }),
  z.strictObject({
    kind: z.literal('file-write'),
    ...rootPattern.shape,
  }),
  z.strictObject({
    kind: z.literal('mcp'),
    server: z.string().min(1).max(256),
    tool: z.string().min(1).max(256).optional(),
  }),
  z.strictObject({
    kind: z.literal('network'),
    host: z.string().min(1).max(253),
  }),
  z.strictObject({
    kind: z.literal('tool'),
    toolName: z.string().min(1).max(256),
  }),
  z.strictObject({
    kind: z.literal('browser-upload'),
    origin: z.string().min(1).max(2048),
    location: rootPattern.optional(),
  }),
]);

export const CoreApprovalGrantOfferSchema = z.strictObject({
  grantId: id,
  scope: z.enum(['session', 'project', 'global']),
  target: CoreApprovalRuleTargetSchema,
});

export const CoreApprovalListedRequestSchema = CoreApprovalRequestSchema.extend(
  {
    presentation: z
      .strictObject({
        toolCallId: id.nullable(),
        details: CoreApprovalRequestDetailsSchema,
        explainable: z.boolean(),
        deferredAt: timestamp.nullable().optional(),
        grantOffers: z.array(CoreApprovalGrantOfferSchema).max(16).optional(),
        secretInput: CoreApprovalSecretInputSchema.optional(),
      })
      .optional(),
  },
);
export type CoreApprovalListedRequest = z.output<
  typeof CoreApprovalListedRequestSchema
>;

export const CoreApprovalNegotiatedListedRequestSchema =
  CoreApprovalListedRequestSchema.extend({ expiresAt: timestamp.nullable() });
export type CoreApprovalNegotiatedListedRequest = z.output<
  typeof CoreApprovalNegotiatedListedRequestSchema
>;

export const CoreApprovalRequestListParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  states: z
    .array(z.enum(CORE_APPROVAL_REQUEST_STATES))
    .max(CORE_APPROVAL_REQUEST_STATES.length),
  cursor: id.nullable(),
  limit: z.number().int().min(1).max(500),
  revision: z
    .union([
      z.literal(CORE_APPROVAL_REQUEST_LIST_SCHEMA_REVISION),
      z.literal(CORE_APPROVAL_REQUEST_LIST_DEFERRED_REVISION),
      z.literal(CORE_APPROVAL_REQUEST_LIST_GRANT_OFFER_REVISION),
    ])
    .optional(),
});

export const CoreApprovalRequestListResultSchema = z.strictObject({
  requests: z.array(CoreApprovalListedRequestSchema),
  nextCursor: id.nullable(),
  viewer: z
    .strictObject({
      canAnswerQuestions: z.boolean(),
      canApprove: z.boolean(),
    })
    .optional(),
});

const respondFields = {
  requestId: id,
  policyRevision: revision,
  decision: z.enum(['allow', 'deny']),
  stopTurn: z.boolean(),
  message: z.string().max(4096).nullable(),
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: id }),
};

export const CoreApprovalRequestRespondParamsSchema = z.union([
  z.strictObject({
    ...respondFields,
    createRule: z.literal('suggested').nullable(),
  }),
  z.strictObject({
    ...respondFields,
    revision: z.literal(CORE_APPROVAL_REQUEST_RESPOND_GRANT_OFFER_REVISION),
    createRule: z.null(),
    grantId: id.nullable(),
  }),
]);

export const CoreApprovalRequestEventsParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  cursor: CanopyStreamCursorSchema.nullable(),
  revision: z
    .literal(CORE_APPROVAL_REQUEST_EVENTS_GRANT_OFFER_REVISION)
    .optional(),
});

export const CoreApprovalRequestEventsOpenResultSchema = z.strictObject({
  subscriptionId: id,
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});

export const CoreApprovalRequestEventsItemSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('request'),
      request: CoreApprovalRequestSchema,
      occurredAt: timestamp,
    }),
    z.strictObject({
      kind: z.enum(['resolved', 'cancelled', 'expired']),
      requestId: id,
      state: z.enum(['allowed', 'denied', 'cancelled', 'expired']),
      occurredAt: timestamp,
    }),
    z.strictObject({
      kind: z.literal('policy_invalidated'),
      previousRevision: revision,
      revision,
      occurredAt: timestamp,
    }),
  ],
);
export type CoreApprovalRequestEventsItem = z.output<
  typeof CoreApprovalRequestEventsItemSchema
>;

export const CoreApprovalNegotiatedRequestEventsItemSchema =
  z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('request'),
      request: CoreApprovalNegotiatedRequestSchema,
      occurredAt: timestamp,
    }),
    z.strictObject({
      kind: z.enum(['resolved', 'cancelled', 'expired']),
      requestId: id,
      state: z.enum(['allowed', 'denied', 'cancelled', 'expired']),
      occurredAt: timestamp,
    }),
    z.strictObject({
      kind: z.literal('policy_invalidated'),
      previousRevision: revision,
      revision,
      occurredAt: timestamp,
    }),
  ]);
export type CoreApprovalNegotiatedRequestEventsItem = z.output<
  typeof CoreApprovalNegotiatedRequestEventsItemSchema
>;

export function listedRequestsForEarlierReader(
  requests: readonly CoreApprovalNegotiatedListedRequest[],
): CoreApprovalListedRequest[] {
  return requests.flatMap((request) => {
    const { expiresAt, presentation } = request;
    if (expiresAt === null) return [];
    if (presentation === undefined) return [{ ...request, expiresAt }];
    const { toolCallId, details, explainable } = presentation;
    const earlier =
      'deferredAt' in presentation
        ? {
            toolCallId,
            details,
            explainable,
            deferredAt: presentation.deferredAt,
          }
        : { toolCallId, details, explainable };
    return [{ ...request, expiresAt, presentation: earlier }];
  });
}

export function requestEventForEarlierReader(
  item: CoreApprovalNegotiatedRequestEventsItem,
): CoreApprovalRequestEventsItem | null {
  if (item.kind !== 'request') return item;
  const { expiresAt } = item.request;
  if (expiresAt === null) return null;
  return { ...item, request: { ...item.request, expiresAt } };
}

export type CoreApprovalRespondRefusal = {
  kind: 'failed_precondition';
  message: string;
  retry: { kind: 'after_refresh'; resource: 'core.approval.request.list' };
};

export function refuseEarlierRespond(
  request: CoreApprovalNegotiatedRequest,
  params: z.input<typeof CoreApprovalRequestRespondParamsSchema>,
): CoreApprovalRespondRefusal | null {
  if ('revision' in params || request.expiresAt !== null) return null;
  return {
    kind: 'failed_precondition',
    message:
      'This request has no deadline. Read it again at the negotiated revision to answer it.',
    retry: { kind: 'after_refresh', resource: 'core.approval.request.list' },
  };
}

const ErrorSchema = CanopyErrorPayloadSchema.omit({ code: true });

const StreamError = ErrorSchema.extend({
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CORE_APPROVAL_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.approval.request.list': defineCanopyQuery({
      plane: 'core',
      domain: 'approval',
      version: 1,
      placement: 'core-only',
      params: CoreApprovalRequestListParamsSchema,
      result: CoreApprovalRequestListResultSchema,
      error: ErrorSchema.extend({ retry: CanopyQueryRetryDirectiveSchema }),
      idempotency: 'inherent',
      requiredGrants: ['core.approval.read'],
    }),
  },
);

export const CORE_APPROVAL_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.approval.request.respond': defineCanopyInstruction({
      plane: 'core',
      domain: 'approval',
      version: 1,
      placement: 'core-only',
      params: CoreApprovalRequestRespondParamsSchema,
      result: CoreApprovalRequestSchema,
      error: ErrorSchema.extend({ retry: CanopyKeyedRetryDirectiveSchema }),
      idempotency: 'keyed',
      requiredGrants: ['core.approval.respond'],
    }),
  });

export const CORE_APPROVAL_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'core',
  {
    'core.approval.request.events': defineCanopyStream({
      plane: 'core',
      domain: 'approval',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.approval.read'],
      params: CoreApprovalRequestEventsParamsSchema,
      item: CoreApprovalRequestEventsItemSchema,
      end: CanopyStreamEndSchema.extend({ error: StreamError.nullable() }),
      openResult: CoreApprovalRequestEventsOpenResultSchema,
      error: StreamError,
    }),
  },
);
