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

/**
 * The minor schema revision of `core.approval.request.list` (protocol rule
 * 5): each request's `presentation` and the result's `viewer` (CAN-6092).
 */
export const CORE_APPROVAL_REQUEST_LIST_SCHEMA_REVISION = 2;

/**
 * Revision 3 adds `presentation.deferredAt`: when Core deferred a pending
 * request past its turn, so an answer resumes the chat (REG-3134).
 */
export const CORE_APPROVAL_REQUEST_LIST_DEFERRED_REVISION = 3;

/**
 * One negotiated revision across list (4), events (2) and respond (2)
 * (CAN-9137): a reader at it may see a request with no deadline (`expiresAt`
 * null), the grants the host offers, and a secret request's prompt. The
 * operation definitions keep the earlier shape, so only a reader at this
 * revision parses with the `CoreApprovalNegotiated*` schemas. A reader below
 * it never sees a request with no deadline: a host lists and streams it
 * through `listedRequestsForEarlierReader` and
 * `requestEventForEarlierReader`, which skip it, and refuses an earlier
 * answer to it with `refuseEarlierRespond`.
 */
export const CORE_APPROVAL_REQUEST_LIST_GRANT_OFFER_REVISION = 4;
export const CORE_APPROVAL_REQUEST_EVENTS_GRANT_OFFER_REVISION = 2;
export const CORE_APPROVAL_REQUEST_RESPOND_GRANT_OFFER_REVISION = 2;

/** A request as a reader at the negotiated revision reads it: `expiresAt` is null when it waits with no deadline. */
export const CoreApprovalNegotiatedRequestSchema =
  CoreApprovalRequestSchema.extend({ expiresAt: timestamp.nullable() });
export type CoreApprovalNegotiatedRequest = z.output<
  typeof CoreApprovalNegotiatedRequestSchema
>;

/** A secret the person enters elsewhere: its names, labels and reason, never a value. */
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

// Display text as the cloud's own approval card carries it.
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

/** What the person deciding sees of the tool call, as a desktop prompt shows it. */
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

/**
 * A glob relative to a root the host projects: never absolute, a drive or
 * UNC path, home-relative, stepping out with `..`, or carrying a control
 * character or line separator. It checks literal segments only: a glob
 * expansion is checked by the host that projects the rule.
 */
const relativePattern = z
  .string()
  .min(1)
  .max(4096)
  .regex(
    // eslint-disable-next-line no-control-regex -- the pattern refuses them.
    /^(?![\\/~])(?![A-Za-z]:)(?!(?:[\s\S]*[\\/])?\.\.(?:[\\/]|$))[^\u0000-\u001f\u007f\u2028\u2029]+$/,
  );

/** Where a rule applies inside a root, as the host projects it. */
const rootPattern = z.strictObject({ rootId: id, relativePattern });

/**
 * A rule's target as it crosses the protocol. Paths are relative to a root;
 * the host projects its own rule patterns and never sends a host path.
 */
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

/**
 * A rule the host offers with a pending request. An answer grants it by
 * `grantId`; a caller never names a scope or target of its own.
 */
export const CoreApprovalGrantOfferSchema = z.strictObject({
  grantId: id,
  scope: z.enum(['session', 'project', 'global']),
  target: CoreApprovalRuleTargetSchema,
});

/** A listed request; `presentation` only for a revision 2 caller. */
export const CoreApprovalListedRequestSchema = CoreApprovalRequestSchema.extend(
  {
    presentation: z
      .strictObject({
        toolCallId: id.nullable(),
        details: CoreApprovalRequestDetailsSchema,
        /** Whether a denial's reason and stop reach the agent. */
        explainable: z.boolean(),
        /** Revision 3: when Core deferred it past its turn, or null. */
        deferredAt: timestamp.nullable().optional(),
        /** Revision 4: the rules the host lets this answer grant, picked by ID. */
        grantOffers: z.array(CoreApprovalGrantOfferSchema).max(16).optional(),
        /** Revision 4: the secret this request asks for, when it asks for one. */
        secretInput: CoreApprovalSecretInputSchema.optional(),
      })
      .optional(),
  },
);
export type CoreApprovalListedRequest = z.output<
  typeof CoreApprovalListedRequestSchema
>;

/** A listed request at list revision 4, which may have no deadline. */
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
  /** What the caller may answer in the chat; only for a revision 2 caller. */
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
  // At the negotiated revision an answer may grant one offered rule by ID;
  // null answers this call only.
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

/** A stream item at events revision 2, whose request may have no deadline. */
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

/**
 * What a list reader at revision 1 to 3 gets: no request without a deadline,
 * and no revision 4 grant offers or secret prompt. Every other request passes
 * as it is.
 */
export function listedRequestsForEarlierReader(
  requests: readonly CoreApprovalNegotiatedListedRequest[],
): CoreApprovalListedRequest[] {
  return requests.flatMap((request) => {
    // Spread over the request so every property keeps its place.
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

/**
 * What an events reader without a revision gets: null for a request with no
 * deadline, which it skips, and every other item as it is.
 */
export function requestEventForEarlierReader(
  item: CoreApprovalNegotiatedRequestEventsItem,
): CoreApprovalRequestEventsItem | null {
  if (item.kind !== 'request') return item;
  const { expiresAt } = item.request;
  if (expiresAt === null) return null;
  return { ...item, request: { ...item.request, expiresAt } };
}

/** A `core.approval.request.respond` error that asks the caller to read again. */
export type CoreApprovalRespondRefusal = {
  kind: 'failed_precondition';
  message: string;
  retry: { kind: 'after_refresh'; resource: 'core.approval.request.list' };
};

/**
 * The refusal of an answer below respond revision 2 to a pending request with
 * no deadline, which that reader could not have listed; null otherwise.
 */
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

// The approval pages define no operation codes.
const ErrorSchema = CanopyErrorPayloadSchema.omit({ code: true });

const StreamError = ErrorSchema.extend({
  retry: CanopyQueryRetryDirectiveSchema,
});

// Served by the web core only (CAN-4162). Kept out of the composed registries
// because the daemon dispatcher requires a handler for every definition it is
// given and has none for approvals yet.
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
