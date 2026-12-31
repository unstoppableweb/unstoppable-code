import { z } from 'zod';

import { CanopyQueryRequestMetadataSchema } from '../../common';
import { boundedRecord } from '../../bounded-record';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';

export const CORE_INTEGRATION_HOST_GRANT = 'core.integration.host';

export const MCP_HOST_REQUEST_MAX_BODY_BYTES = 1024 * 1024;
export const MCP_HOST_RESPONSE_MAX_BODY_BYTES = 4 * 1024 * 1024;

const id = z.string().min(1).max(512);
const timestamp = z.iso.datetime({ offset: true });
const headerValue = z.string().max(8192);
const base64 = (maxBytes: number): z.ZodString =>
  z
    .string()
    .max(Math.ceil(maxBytes / 3) * 4)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/);

export const MCP_HOST_REQUEST_HEADERS = [
  'accept',
  'content-type',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
] as const;

export const MCP_HOST_RESPONSE_HEADERS = [
  'content-type',
  'mcp-session-id',
  'mcp-protocol-version',
] as const;

const requestHeaders = z.partialRecord(
  z.enum(MCP_HOST_REQUEST_HEADERS),
  headerValue,
);
const responseHeaders = boundedRecord(
  z.partialRecord(z.enum(MCP_HOST_RESPONSE_HEADERS), headerValue),
  MCP_HOST_RESPONSE_HEADERS.length,
);

export const McpHostRequestSchema = z.strictObject({
  requestId: id,
  connectionId: id,
  serverId: id,
  configId: id,
  method: z.enum(['POST', 'GET', 'DELETE']),
  headers: requestHeaders,
  bodyBase64: base64(MCP_HOST_REQUEST_MAX_BODY_BYTES),
  deadlineAt: timestamp,
  chat: z.strictObject({ id, title: z.string().max(120) }),
});

export const McpHostRequestWithdrawalSchema = z.strictObject({
  requestId: id,
  withdrawn: z.literal(true),
  reason: z.enum(['deadline', 'caller_gone', 'redelivery_refused']),
});

export const McpHostRequestsItemSchema = z.union([
  McpHostRequestSchema,
  McpHostRequestWithdrawalSchema,
]);

export type McpHostRequest = z.output<typeof McpHostRequestSchema>;
export type McpHostRequestWithdrawal = z.output<
  typeof McpHostRequestWithdrawalSchema
>;
export type McpHostRequestsItem = z.output<typeof McpHostRequestsItemSchema>;

export function isMcpHostRequestWithdrawal(
  item: McpHostRequestsItem,
): item is McpHostRequestWithdrawal {
  return 'withdrawn' in item;
}

export const McpHostRequestsParamsSchema = z.strictObject({
  cursor: z.null().optional(),
  servingReports: z.literal(true).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const McpHostRequestsOpenResultSchema = z.strictObject({
  subscriptionId: id,
  acceptedCursor: z.null(),
});

export const CORE_INTEGRATION_MCP_HOST_REQUEST_CODES = [
  'core.integration.mcpHostRequestNotFound',
  'core.integration.mcpHostConnectionNotOwned',
] as const;

export const McpHostRequestErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(CORE_INTEGRATION_MCP_HOST_REQUEST_CODES).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const McpHostRequestsEndSchema = CanopyStreamEndSchema.extend({
  error: McpHostRequestErrorSchema.nullable(),
});

export const McpHostRequestRespondParamsSchema = z.strictObject({
  requestId: id,
  status: z.number().int().min(200).max(599),
  headers: responseHeaders,
  bodyBase64: base64(MCP_HOST_RESPONSE_MAX_BODY_BYTES),
});

export const McpHostRequestRespondResultSchema = z.strictObject({
  requestId: id,
  outcome: z.enum(['applied', 'already_settled']),
  settledAt: timestamp,
});

export type McpHostRequestRespondParams = z.output<
  typeof McpHostRequestRespondParamsSchema
>;
export type McpHostRequestRespondResult = z.output<
  typeof McpHostRequestRespondResultSchema
>;

export const MCP_HOST_SERVING_CAUSES = [
  'start_failed',
  'proxy_unavailable',
  'upstream_unreachable',
  'timed_out',
  'refused',
  'unknown',
] as const;

export const McpHostServingCauseSchema = z.enum(MCP_HOST_SERVING_CAUSES);

export const McpHostServingServerSchema = z.strictObject({
  serverId: id,
  configId: id,
  state: z.enum(['ready', 'unreachable']),
  cause: McpHostServingCauseSchema.optional(),
  message: z.string().max(300).optional(),
});

export const McpHostStatusReportParamsSchema = z.strictObject({
  servers: z.array(McpHostServingServerSchema).max(256),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const McpHostStatusReportResultSchema = z.strictObject({
  reportedAt: timestamp,
  servers: z.number().int().min(0),
});

export type McpHostServingCause = z.output<typeof McpHostServingCauseSchema>;
export type McpHostServingServer = z.output<typeof McpHostServingServerSchema>;

export const CORE_INTEGRATION_MCP_HOST_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.integration.mcpHostRequests': defineCanopyStream({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_HOST_GRANT],
      params: McpHostRequestsParamsSchema,
      openResult: McpHostRequestsOpenResultSchema,
      item: McpHostRequestsItemSchema,
      end: McpHostRequestsEndSchema,
      error: McpHostRequestErrorSchema,
    }),
  });

export const CORE_INTEGRATION_MCP_HOST_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.integration.mcpHostRequest.respond': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_HOST_GRANT],
      params: McpHostRequestRespondParamsSchema,
      result: McpHostRequestRespondResultSchema,
      error: McpHostRequestErrorSchema,
    }),
    'core.integration.mcpHostStatus.report': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_HOST_GRANT],
      params: McpHostStatusReportParamsSchema,
      result: McpHostStatusReportResultSchema,
      error: McpHostRequestErrorSchema,
    }),
  });
