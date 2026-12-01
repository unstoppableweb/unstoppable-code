import { z } from 'zod';
import { defineHostTool } from '../../host-tool';
import { gateTool, isToolOnServer } from '../../policy-gate';
import {
  hostGetResultSchema,
  projectHostSummary,
  type HostCapability,
} from '../../host-wire/discovery';
import type { ResolvedHost } from '../../hosts';
import type { ServerAuthorizedToolContext, ToolDefinition } from '../../types';
import { runConnectedHostGet } from '../remote/remote-get';

function capabilities(
  context: ServerAuthorizedToolContext,
  host: ResolvedHost,
): HostCapability[] {
  const result: HostCapability[] = [];
  for (const tool of context.registry) {
    const support = tool.hostSupport;
    if (
      support === null ||
      !isToolOnServer(tool, 'tasks') ||
      !gateTool(tool, context.policy, 'tasks', context.openFeatureGates).allowed
    )
      continue;
    if (
      !(tool.hostFeatureGates?.[host.kind] ?? []).every((gate) =>
        context.openFeatureGates.has(gate),
      )
    )
      continue;
    if (!support[host.kind]) {
      result.push({
        tool: tool.name,
        supported: false,
        reason: 'host_unsupported',
      });
    } else if (
      host.kind === 'connected' &&
      tool.requiredHostCapability !== null &&
      !host.remote.capabilities.includes(tool.requiredHostCapability)
    ) {
      result.push({
        tool: tool.name,
        supported: false,
        reason: 'needs_update',
      });
    } else {
      result.push({ tool: tool.name, supported: true });
    }
  }
  return result;
}

export const hostGet: ToolDefinition = defineHostTool({
  name: 'host_get',
  title: 'Get a host',
  description:
    'Returns host status and the tools available to this connection, including update requirements.',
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
    testCase: 'predicts every admitted fixture call on %s exactly',
  },
  shippingPreconditions: [],
  shippingSlice: 'S6',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Reading host details',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: ['remote:control'],
  },
  requiredHostCapability: null,
  paging: null,
  input: z.strictObject({ host: z.string() }),
  output: hostGetResultSchema,
  managed: async (input, context) => {
    const host: ResolvedHost = { kind: 'managed', host: 'linux-managed' };
    return {
      ok: true,
      output: {
        ...projectHostSummary(context, host),
        lastSeenAt: null,
        capabilities: capabilities(context, host),
        limits: {
          tasksPerHour: context.policy.limits.tasksPerHour,
          aiCreditCeiling: context.policy.limits.aiCreditCeiling,
        },
      },
      text: 'Host details loaded.',
    };
  },
  connected: async (input, context, remote) => {
    const outcome = await runConnectedHostGet(context, remote);
    if (!outcome.ok) return outcome;
    const host: ResolvedHost = {
      kind: 'connected',
      host: remote.hostCode,
      remote,
    };
    return {
      ok: true,
      output: {
        ...projectHostSummary(context, host),
        lastSeenAt: outcome.output.remote.lastSeenAt,
        capabilities: capabilities(context, host),
      },
      text: 'Host details loaded.',
    };
  },
});
