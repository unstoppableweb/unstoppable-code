import { z } from 'zod';
import { defineTool } from '../../define-tool';
import { listHosts } from '../../hosts';
import { hostIdSchema } from '../../host-wire';
import {
  hostListResultSchema,
  projectHostSummary,
} from '../../host-wire/discovery';
import { runConnectedHostList } from '../remote/remote-list';
import type { ToolDefinition } from '../../types';

export const hostList: ToolDefinition = defineTool({
  name: 'host_list',
  title: 'List hosts',
  description:
    'Lists the hosts available to this connection and their current status.',
  server: 'tasks',
  group: 'tasks',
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
    actsOnRemote: false,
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
      'lists managed first then latest-seen hosts, without internal IDs or names',
  },
  shippingPreconditions: [],
  shippingSlice: 'S6',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: {
    kind: 'cursor',
    defaultLimit: 50,
    maxLimit: 50,
    cursorType: 'UUID',
  },
  input: z.strictObject({
    limit: z.number().int().min(1).max(50).default(50),
    cursor: z.uuid().optional(),
  }),
  output: hostListResultSchema,
  run: async (input, context) => {
    const outcome = await runConnectedHostList(input, context, {
      toolName: 'host_list',
      load: () => listHosts(context),
      key: (host) => host.host,
      project: (host) => projectHostSummary(context, host),
      bindingKey: 'hosts',
      positionKey: 'afterHost',
      positionValue: hostIdSchema,
    });
    if (!outcome.ok) return outcome;
    return {
      ok: true,
      output: {
        hosts: outcome.output.items,
        nextCursor: outcome.output.nextCursor,
      },
      text: 'Hosts loaded.',
    };
  },
});
