import { z } from 'zod';
import { defineHostTool } from '../../host-tool';
import {
  hostInventoryResultSchema,
  projectHostInventory,
} from '../../host-wire/discovery';
import { runConnectedHostInventoryGet } from '../remote/remote-inventory-get';
import type { ToolDefinition } from '../../types';

export const hostInventoryGet: ToolDefinition = defineHostTool({
  name: 'host_inventory_get',
  title: 'Get host inventory',
  description:
    'Lists synced plugins, skills, collections and MCP servers. A live inventory read is not supported yet.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  confirmation: null,
  markers: {
    defaultOff: false,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: true,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/hosts/host-discovery.test.ts',
    testCase:
      'calls the existing inventory service and projects neutral items with host IDs',
  },
  shippingPreconditions: [],
  shippingSlice: 'S6',
  hostSupport: {
    managed: false,
    connected: true,
    action: 'Reading host inventory',
  },
  hostFeatureGates: { managed: [], connected: ['remote:control'] },
  requiredHostCapability: null,
  paging: {
    kind: 'cursor',
    defaultLimit: 50,
    maxLimit: 100,
    cursorType: 'UUID',
  },
  input: z.strictObject({
    host: z.string(),
    kind: z.enum(['plugin', 'skill', 'collection', 'mcp_server']).optional(),
    limit: z.number().int().min(1).max(100).default(50),
    cursor: z.uuid().optional(),
    noCache: z.boolean().default(false),
  }),
  output: hostInventoryResultSchema,
  connected: async (input, context, remote) => {
    const outcome = await runConnectedHostInventoryGet(input, context, remote);
    if (!outcome.ok) return outcome;
    return {
      ok: true,
      output: projectHostInventory(outcome.output, remote.hostCode),
      text: outcome.text,
    };
  },
});
