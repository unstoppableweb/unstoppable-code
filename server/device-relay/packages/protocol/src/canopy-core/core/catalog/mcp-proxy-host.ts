import { z } from 'zod';
import { findSharedTextCredentialRule } from '../../../shared-containers/capability-definitions';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { CanopyErrorKindSchema } from '../../errors';
import { McpProxyStateSchema } from './mcp-proxy-ops';

export const MCP_PROXY_HOST_PEER_GRANT =
  'core.catalog.mcpServer.proxyHost.peer';

const count = z.int().nonnegative();
const correlation = { parentId: count, requestId: count };
const port = z.int().min(1).max(65535);
const portParams = z.strictObject({ port });

export const McpProxyHostMessageSchema = z
  .string()
  .min(1)
  .max(500)
  .refine((value) => findSharedTextCredentialRule(value) === null);

export const MCP_PROXY_HOST_METHODS = [
  'checkPort',
  'setPreferredPort',
  'bindPort',
  'restorePreferredPort',
] as const;

export const McpProxyHostRequestSchema = z.discriminatedUnion('method', [
  z.strictObject({
    ...correlation,
    deadlineAtMs: count,
    method: z.literal('checkPort'),
    params: portParams,
  }),
  z.strictObject({
    ...correlation,
    deadlineAtMs: count,
    method: z.literal('setPreferredPort'),
    params: portParams,
  }),
  z.strictObject({
    ...correlation,
    deadlineAtMs: count,
    method: z.literal('bindPort'),
    params: portParams,
  }),
  z.strictObject({
    ...correlation,
    deadlineAtMs: count,
    method: z.literal('restorePreferredPort'),
    params: portParams,
  }),
]);
export type McpProxyHostRequest = z.infer<typeof McpProxyHostRequestSchema>;

export const McpProxyHostReplySchema = z.union([
  z.strictObject({
    ...correlation,
    method: z.literal('checkPort'),
    ok: z.literal(true),
    result: z.strictObject({}),
  }),
  z.strictObject({
    ...correlation,
    method: z.enum(['setPreferredPort', 'bindPort', 'restorePreferredPort']),
    ok: z.literal(true),
    result: McpProxyStateSchema,
  }),
  z.strictObject({
    ...correlation,
    method: z.enum(MCP_PROXY_HOST_METHODS),
    ok: z.literal(false),
    reason: z.enum(['portInUse', 'failed']),
    message: McpProxyHostMessageSchema,
  }),
  z.strictObject({
    ...correlation,
    method: z.enum(MCP_PROXY_HOST_METHODS),
    ok: z.literal(false),
    reason: z.enum(['unavailable', 'expired', 'denied']),
  }),
]);
export type McpProxyHostReply = z.infer<typeof McpProxyHostReplySchema>;

const host = {
  plane: 'core',
  domain: 'catalog',
  version: 1,
  placement: 'core-only',
  requiredGrants: [MCP_PROXY_HOST_PEER_GRANT],
  error: z.strictObject({
    kind: CanopyErrorKindSchema,
    message: z.literal('MCP proxy host unavailable'),
    code: z.literal('core.catalog.mcpServer.proxyHost.unavailable').optional(),
    retry: z.strictObject({ kind: z.literal('never') }),
  }),
} as const;
const deadlineAt = z.iso.datetime({ offset: true }).max(64).optional();
const _meta = z.strictObject({ deadlineAt }).optional();

export const CORE_CATALOG_MCP_PROXY_HOST_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.catalog.mcpServer.proxyHost.requests': defineCanopyStream({
      ...host,
      idempotency: 'inherent',
      params: z.strictObject({ cursor: z.null().optional(), _meta }),
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: z.null(),
      }),
      item: McpProxyHostRequestSchema,
      end: CanopyStreamEndSchema.extend({ error: host.error.nullable() }),
    }),
  });

export const CORE_CATALOG_MCP_PROXY_HOST_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.mcpServer.proxyHost.respond': defineCanopyInstruction({
      ...host,
      idempotency: 'none',
      params: z.strictObject({ reply: McpProxyHostReplySchema, _meta }),
      result: z.strictObject({}),
    }),
  });
