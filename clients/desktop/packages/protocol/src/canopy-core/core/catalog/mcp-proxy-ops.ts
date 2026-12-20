import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import { inherentOperationErrorSchema } from '../shared';
import { CATALOG_GRANTS } from './operations';

const McpProxyStatusSchema = z.enum(['stopped', 'running', 'error']);

export const McpProxyStateSchema = z.object({
  port: z.number().int().min(1).max(65535),
  status: McpProxyStatusSchema,
  portLocked: z.boolean().optional(),
  refreshedAt: z.string().optional(),
  error: z.string().optional(),
});

export type McpProxyState = z.infer<typeof McpProxyStateSchema>;

export const CORE_CATALOG_MCP_PROXY_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.mcpServer.proxy.getState': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: z.strictObject({
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: McpProxyStateSchema,
      error: inherentOperationErrorSchema([
        'core.catalog.mcpServer.proxy.unavailable',
      ]),
    }),
  });

export const CORE_CATALOG_MCP_PROXY_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.mcpServer.proxy.applyPort': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CATALOG_GRANTS.write],
      params: z.strictObject({
        port: z.number().int().min(1).max(65535),
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: McpProxyStateSchema,
      error: inherentOperationErrorSchema([
        'core.catalog.mcpServer.proxy.unavailable',
        'core.catalog.mcpServer.proxy.portInUse',
        'core.catalog.mcpServer.proxy.invalidPort',
      ]),
    }),
  });
