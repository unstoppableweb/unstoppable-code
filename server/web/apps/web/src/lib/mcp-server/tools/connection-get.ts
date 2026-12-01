import { z } from 'zod';
import {
  MANAGED_HOST,
  SERVER_TOOL_GROUPS,
  TOOL_ACCESS,
  type ToolAccess,
  type ToolGroup,
} from '@/lib/oauth-server/contract';
import { defineTool } from '../define-tool';
import { MANAGED_HOST_ID } from '../hosts';
import { hostCodesForRemoteIds } from '../remotes/registry';
import { listedTools } from '../organization-listing';
import { getOrganizationStatusProjection } from './organization-status';

const uuid = z.string().uuid();
const access = z.enum(TOOL_ACCESS);
const groupsSchema = z.strictObject({
  account: access.optional(),
  digests: access.optional(),
  usage: access.optional(),
  billing: access.optional(),
  org: access.optional(),
  library: access.optional(),
  work: access.optional(),
  memory: access.optional(),
  tasks: access.optional(),
});
const confirmationSchema = z.strictObject({
  profile: z.enum(['act', 'ask_first']),
  settings: z.enum(['act', 'ask_first']),
  membership: z.enum(['act', 'ask_first']),
  sharing: z.enum(['act', 'ask_first']),
  content: z.enum(['act', 'ask_first']),
  task: z.enum(['act', 'ask_first']),
  pipeline: z.enum(['act', 'ask_first']),
  destructive: z.enum(['act', 'ask_first']),
});
const limitsSchema = z.strictObject({
  callsPerMinute: z.number().int().min(1).max(60),
  tasksPerHour: z.number().int().min(1).max(10),
  emailPerHour: z.number().int().min(1).max(10),
  liveReadsPerMinute: z.number().int().min(1).max(6),
  aiCreditCeiling: z.string().nullable(),
});
const organizationSchema = z.strictObject({
  mode: z.enum(['all', 'selected']),
  organizationIds: z.array(uuid).max(500),
  overrides: z.array(z.strictObject({ organizationId: uuid, access })).max(500),
  status: z.array(
    z.strictObject({ organizationId: uuid, lapsed: z.boolean() }),
  ),
});
const hostCode = z.string().regex(/^[0-9abcdefghjkmnpqrstvwxyz]{10}$/);
const connectedHostsSchema = z.strictObject({
  mode: z.enum(['all', 'selected']),
  hosts: z.array(hostCode).max(500),
});
const hostsSchema = z.strictObject({
  managed: z.boolean(),
  connected: connectedHostsSchema,
  exposeNames: z.boolean(),
});
const projectsSchema = z.strictObject({
  mode: z.enum(['all', 'selected']),
  targets: z
    .array(
      z.strictObject({
        host: z.union([z.literal(MANAGED_HOST_ID), hostCode]),
        projectId: uuid,
      }),
    )
    .max(500),
});

const outputSchema = z.strictObject({
  connectionId: uuid,
  server: z.enum(['account', 'tasks']),
  status: z.enum(['active', 'paused', 'revoked', 'expired']),
  clientName: z.string().min(1).max(120),
  verified: z.boolean(),
  createdAt: z.string(),
  expiresAt: z.string().nullable(),
  revision: z.number().int().positive(),
  scopes: z.array(z.string()),
  groups: groupsSchema,
  tools: z.strictObject({
    enabled: z.array(z.string()),
    disabled: z.array(z.string()),
    enabledDefaultOff: z.array(z.string()),
  }),
  confirmation: confirmationSchema,
  limits: limitsSchema,
  duration: z.strictObject({ expiresAt: z.string().nullable() }),
  organizations: organizationSchema.optional(),
  hosts: hostsSchema.optional(),
  projects: projectsSchema.optional(),
});

type ConnectionGetOutput = z.infer<typeof outputSchema>;

/** Reports only the authenticated connection's current grants and targets. */
export const connectionGet = defineTool({
  name: 'connection_get',
  server: ['account', 'tasks'],
  title: 'Connection access',
  description:
    'Shows this connection’s current scopes, enabled tools, access limits, and selected targets. It does not expose credentials or other connections.',
  group: 'account',
  access: 'read',
  requiredScope: 'account:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'new',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/connection-get.test.ts',
    testCase:
      'returns the connection projection when allowed and rejects unexpected arguments',
  },
  shippingPreconditions: [],
  shippingSlice: 'S1',
  input: z.strictObject({}),
  output: outputSchema,
  run: async (_input, context) => {
    const enabled = (await listedTools(context)).map((tool) => tool.name);
    const groups: Partial<Record<ToolGroup, ToolAccess>> = {};
    for (const group of SERVER_TOOL_GROUPS[context.server]) {
      const groupAccess = context.policy.groups[group];
      if (groupAccess !== undefined) groups[group] = groupAccess;
    }

    const expiresAt = context.connection.expiresAt?.toISOString() ?? null;
    const result: ConnectionGetOutput = {
      connectionId: context.connection.externalId,
      server: context.server,
      status: context.connection.status,
      clientName: context.connection.clientName,
      verified: context.connection.verified,
      createdAt: context.connection.createdAt.toISOString(),
      expiresAt,
      revision: context.connection.revision,
      scopes: [...context.grantedScopes],
      groups,
      tools: {
        enabled,
        disabled: [...context.policy.tools.disabled],
        enabledDefaultOff: [...context.policy.tools.enabledDefaultOff],
      },
      confirmation: context.policy.confirmation,
      limits: context.policy.limits,
      duration: { expiresAt },
    };

    if (context.server === 'account') {
      const organizationStatus = await getOrganizationStatusProjection(
        context.user.id,
      );
      const currentOrganizations = organizationStatus.organizations.filter(
        (organization) =>
          context.policy.organizations.mode === 'all' ||
          context.policy.organizations.organizationIds.includes(
            organization.organizationId,
          ),
      );
      result.organizations = {
        mode: context.policy.organizations.mode,
        organizationIds: [...context.policy.organizations.organizationIds],
        overrides: context.policy.organizations.overrides.map((override) => ({
          organizationId: override.organizationId,
          access: override.access,
        })),
        status: currentOrganizations.map((organization) => ({
          organizationId: organization.organizationId,
          lapsed: !organization.teamsEntitled,
        })),
      };
    } else {
      const codes = await hostCodesForRemoteIds(context, [
        ...context.policy.hosts.connected.remoteIds,
        ...context.policy.projects.targets.flatMap((target) =>
          target.host === MANAGED_HOST ? [] : [target.host],
        ),
      ]);
      result.hosts = {
        managed: context.policy.hosts.managed,
        connected: {
          mode: context.policy.hosts.connected.mode,
          hosts: context.policy.hosts.connected.remoteIds.flatMap((id) => {
            const code = codes.get(id);
            return code === undefined ? [] : [code];
          }),
        },
        exposeNames: context.policy.hosts.exposeNames,
      };
      result.projects = {
        mode: context.policy.projects.mode,
        targets: context.policy.projects.targets.flatMap((target) => {
          const host =
            target.host === MANAGED_HOST
              ? MANAGED_HOST_ID
              : codes.get(target.host);
          return host === undefined
            ? []
            : [{ host, projectId: target.projectId }];
        }),
      };
    }

    return {
      ok: true,
      output: result,
      text: `This ${context.server} connection is ${context.connection.status} and has ${enabled.length} enabled tools.`,
    };
  },
});
