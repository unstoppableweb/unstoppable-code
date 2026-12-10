import { z } from 'zod';

import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyJsonValueSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';

/*
 * Correlated requests from core to one leased client, and the client's
 * answers (CAN-6995 S4). Spec-first: no core serves them yet. The binding
 * resolves the lease from the authenticated caller, never from params.
 */

const id = z.string().min(1).max(512);
const timestamp = z.iso.datetime({ offset: true });

export const CORE_CLIENT_REQUEST_KINDS = [
  'interface_tool',
  'native_intent',
  'presentation',
] as const;

const InterfaceToolRequestPayloadSchema = z.strictObject({
  kind: z.literal('interface_tool'),
  toolName: z.string().min(1).max(256),
  argumentsSchemaId: id,
  resultSchemaId: id,
  arguments: CanopyJsonValueSchema,
});

const NativeIntentRequestPayloadSchema = z.strictObject({
  kind: z.literal('native_intent'),
  intent: z.enum([
    'open_external',
    'reveal_file',
    'show_notification',
    'request_microphone',
    'apply_package_update',
  ]),
  parameters: z.array(
    z.strictObject({
      name: z.string().max(128),
      value: z.string().max(8192),
    }),
  ),
});

const PresentationRequestPayloadSchema = z.strictObject({
  kind: z.literal('presentation'),
  request: z.enum(['show_files', 'open_artifact', 'focus_chat', 'ask_user']),
  resourceRefs: z.array(
    z.strictObject({
      kind: z.enum([
        'workspace',
        'worktree',
        'chat',
        'turn',
        'plan',
        'pipeline_execution',
        'agent_session',
        'artifact',
        'archive',
        'review',
      ]),
      id,
      revision: z.number().int().nonnegative().optional(),
      digest: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    }),
  ),
  message: z.string().max(20_000).nullable(),
});

const requestFields = {
  requestId: id,
  leaseId: id,
  createdAt: timestamp,
  deadlineAt: timestamp,
  cancellationToken: id,
};

export const CoreClientRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...requestFields,
    kind: z.literal('interface_tool'),
    payload: InterfaceToolRequestPayloadSchema,
  }),
  z.strictObject({
    ...requestFields,
    kind: z.literal('native_intent'),
    payload: NativeIntentRequestPayloadSchema,
  }),
  z.strictObject({
    ...requestFields,
    kind: z.literal('presentation'),
    payload: PresentationRequestPayloadSchema,
  }),
]);
export type CoreClientRequest = z.output<typeof CoreClientRequestSchema>;

const StreamParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

const StreamOpenResultSchema = z.strictObject({
  subscriptionId: id,
  cursor: CanopyStreamCursorSchema.nullable(),
});

// The client request pages define no operation codes.
const ErrorSchema = CanopyErrorPayloadSchema.omit({ code: true });
const StreamErrorSchema = ErrorSchema.extend({
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CoreClientRequestRespondParamsSchema = z.strictObject({
  requestId: id,
  outcome: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('completed'),
      resultSchemaId: id,
      result: CanopyJsonValueSchema,
    }),
    z.strictObject({
      kind: z.literal('declined'),
      reason: z.enum([
        'user_declined',
        'capability_withdrawn',
        'client_closing',
      ]),
    }),
    z.strictObject({
      kind: z.literal('failed'),
      errorKind: z.enum([
        'invalid_argument',
        'permission_denied',
        'capability_unavailable',
        'cancelled',
        'deadline_exceeded',
        'internal',
      ]),
      code: z.string().max(128),
      message: z.string().max(2048),
    }),
  ]),
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: id }),
});

export const CoreClientRequestRespondResultSchema = z.strictObject({
  accepted: z.boolean(),
  duplicate: z.boolean(),
  completedAt: timestamp,
});

export const CoreClientRequestEventsItemSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('cancelled'),
    requestId: id,
    reason: z.enum([
      'caller_cancelled',
      'deadline_elapsed',
      'lease_lost',
      'superseded',
    ]),
    occurredAt: timestamp,
  }),
  z.strictObject({
    kind: z.literal('completed'),
    requestId: id,
    duplicate: z.boolean(),
    occurredAt: timestamp,
  }),
]);
export type CoreClientRequestEventsItem = z.output<
  typeof CoreClientRequestEventsItemSchema
>;

const streamEnd = CanopyStreamEndSchema.extend({
  error: StreamErrorSchema.nullable(),
});

/** Cataloged, not registered: no core serves client requests yet (CAN-6995 S4). */
export const CORE_CLIENT_REQUEST_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.client.request.respond': defineCanopyInstruction({
      plane: 'core',
      domain: 'client',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.client.respond'],
      params: CoreClientRequestRespondParamsSchema,
      result: CoreClientRequestRespondResultSchema,
      error: ErrorSchema.extend({ retry: CanopyKeyedRetryDirectiveSchema }),
    }),
  });

/** Cataloged, not registered: no core serves client requests yet (CAN-6995 S4). */
export const CORE_CLIENT_REQUEST_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.client.requests': defineCanopyStream({
      plane: 'core',
      domain: 'client',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.client.respond'],
      params: StreamParamsSchema,
      item: CoreClientRequestSchema,
      end: streamEnd,
      openResult: StreamOpenResultSchema,
      error: StreamErrorSchema,
    }),
    'core.client.request.events': defineCanopyStream({
      plane: 'core',
      domain: 'client',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.client.respond'],
      params: StreamParamsSchema,
      item: CoreClientRequestEventsItemSchema,
      end: streamEnd,
      openResult: StreamOpenResultSchema,
      error: StreamErrorSchema,
    }),
  });
