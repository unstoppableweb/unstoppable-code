import { z } from 'zod';

import { CanopyJsonValueSchema } from '../../errors';
import { boundedRecord } from '../../bounded-record';
import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import { CORE_INTEGRATION_GRANTS } from './operations';

export const SHARED_CONNECTION_CHAT_ID_MAX_LENGTH = 256;

export const SHARED_CONNECTION_CLAIM_HEADER = 'x-canopy-connection-claim';

const ProjectIdSchema = z.string().min(1).max(128);

export const SHARED_CONNECTION_WRITE_LIST_MAX_CONNECTIONS = 16;

export const SharedConnectionWriteListSchema = boundedRecord(
  z
    .record(
      z.string().min(1).max(128),
      z.array(z.string().min(1).max(128)).max(64),
    )
    .refine((writes) => JSON.stringify(writes).length <= 2048, {
      message: 'The write list is too long.',
    }),
  SHARED_CONNECTION_WRITE_LIST_MAX_CONNECTIONS,
  'At most 16 connections may list writes.',
);
export type SharedConnectionWriteList = z.output<
  typeof SharedConnectionWriteListSchema
>;

export const SharedConnectionSessionIssueParamsSchema = z
  .strictObject({
    projectId: ProjectIdSchema,
    chatId: z.string().min(1).max(SHARED_CONNECTION_CHAT_ID_MAX_LENGTH),
    run: z.literal('scheduled').optional(),
    writes: SharedConnectionWriteListSchema.optional(),
  })
  .refine(
    (params) => params.run === 'scheduled' || params.writes === undefined,
    {
      message: 'Only a scheduled run lists writes.',
      path: ['writes'],
    },
  );

export const SharedConnectionInForceSchema = z
  .object({
    id: z.string().min(1).max(128),
    serverKey: z.string().min(1).max(512),
    configId: z.string().min(1).max(128),
    name: z.string().max(512),
    identityKind: z.enum(['user', 'bot']),
    status: z.enum(['pending', 'connected', 'needsSignIn', 'disconnected']),
    routeId: z.string().min(1).max(64),
    tools: z.array(z.string().min(1).max(256)).max(2048).nullable(),
  })
  .catchall(CanopyJsonValueSchema);
export type SharedConnectionInForce = z.output<
  typeof SharedConnectionInForceSchema
>;

export const SharedConnectionSessionIssueResultSchema = z
  .object({
    claim: z.string().min(1).max(4096),
    expiresAt: z.string().min(1).max(64),
    project: z
      .object({
        id: ProjectIdSchema,
        name: z.string().max(512),
      })
      .catchall(CanopyJsonValueSchema),
    connections: z.array(SharedConnectionInForceSchema).max(512),
  })
  .catchall(CanopyJsonValueSchema);
export type SharedConnectionSessionIssueResult = z.output<
  typeof SharedConnectionSessionIssueResultSchema
>;

export const SHARED_CONNECTION_SESSION_CODES = [
  'core.integration.sharedConnection.notOnProject',
  'core.integration.sharedConnection.projectArchived',
  'core.integration.sharedConnection.projectNotSetUp',
  'core.integration.sharedConnection.chatInOtherProject',
  'core.integration.sharedConnection.desktopOnly',
] as const;

export const CORE_INTEGRATION_SHARED_CONNECTION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.integration.sharedConnection.session.issue': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_GRANTS.write],
      params: SharedConnectionSessionIssueParamsSchema,
      result: SharedConnectionSessionIssueResultSchema,
      error: inherentOperationErrorSchema(SHARED_CONNECTION_SESSION_CODES),
    }),
  });

const OrganizationIdSchema = z.string().min(1).max(128);
const ConnectionIdSchema = z.string().min(1).max(128);
const KeyedMetaSchema = CanopyRequestMetadataSchema.extend({
  idempotencyKey: z.string().min(1).max(512),
});

export const ORGANIZATION_CONNECTION_PROJECTS_MAX = 2048;

export const OrganizationConnectionSchema = z
  .object({
    id: ConnectionIdSchema,
    serverKey: z.string().min(1).max(512),
    configId: z.string().min(1).max(128),
    name: z.string().max(512),
    serviceName: z.string().max(512),
    label: z.string().max(80).nullable(),
    identityKind: z.enum(['user', 'bot']),
    status: z.enum(['pending', 'connected', 'needsSignIn', 'disconnected']),
    connectedBy: z
      .object({ name: z.string().max(512) })
      .catchall(CanopyJsonValueSchema)
      .nullable(),
    connectedAt: z.string().max(64).nullable(),
    organizationDefault: z.boolean(),
    projects: z
      .array(
        z
          .object({ id: z.string().min(1).max(128), name: z.string().max(512) })
          .catchall(CanopyJsonValueSchema),
      )
      .max(ORGANIZATION_CONNECTION_PROJECTS_MAX),
    excludedProjects: z
      .array(
        z
          .object({ id: z.string().min(1).max(128), name: z.string().max(512) })
          .catchall(CanopyJsonValueSchema),
      )
      .max(ORGANIZATION_CONNECTION_PROJECTS_MAX)
      .optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type OrganizationConnection = z.output<
  typeof OrganizationConnectionSchema
>;

export const SharedConnectionListParamsSchema = z.strictObject({
  organizationId: OrganizationIdSchema,
});

export const SharedConnectionOwnSchema = z
  .object({
    serverKey: z.string().min(1).max(512),
    name: z.string().max(512),
  })
  .catchall(CanopyJsonValueSchema);
export type SharedConnectionOwn = z.output<typeof SharedConnectionOwnSchema>;

export const SharedConnectionCatalogEntrySchema = z
  .object({
    serverKey: z.string().min(1).max(512),
    name: z.string().max(512),
    identityKind: z.enum(['user', 'bot']),
    available: z.boolean(),
  })
  .catchall(CanopyJsonValueSchema);
export type SharedConnectionCatalogEntry = z.output<
  typeof SharedConnectionCatalogEntrySchema
>;

export const SharedConnectionToolsParamsSchema = z.strictObject({
  organizationId: OrganizationIdSchema,
  connectionId: ConnectionIdSchema,
  projectId: z.string().min(1).max(128).optional(),
});

export const SharedConnectionToolSchema = z
  .object({
    name: z.string().min(1).max(256),
    title: z.string().max(256).optional(),
    description: z.string().max(1024).optional(),
    readOnly: z.boolean().optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type SharedConnectionTool = z.output<typeof SharedConnectionToolSchema>;

export const SharedConnectionToolsResultSchema = z
  .object({
    tools: z.array(SharedConnectionToolSchema).max(1000),
  })
  .catchall(CanopyJsonValueSchema);
export type SharedConnectionToolsResult = z.output<
  typeof SharedConnectionToolsResultSchema
>;

export const SHARED_CONNECTION_USAGE_PAGE_LIMIT = 100;

export const SharedConnectionUsageListParamsSchema = z.strictObject({
  organizationId: OrganizationIdSchema,
  connectionId: ConnectionIdSchema.optional(),
  projectId: z.string().min(1).max(128).optional(),
  personId: z.string().min(1).max(128).optional(),
  cursor: z.string().min(1).max(64).optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(SHARED_CONNECTION_USAGE_PAGE_LIMIT)
    .optional(),
});

const UsageRefSchema = z
  .object({
    id: z.string().max(128).nullable(),
    name: z.string().max(512),
  })
  .catchall(CanopyJsonValueSchema);

export type SharedConnectionUsageListParams = z.output<
  typeof SharedConnectionUsageListParamsSchema
>;

export const SharedConnectionUseSchema = z
  .object({
    id: z.string().min(1).max(128),
    at: z.string().max(64),
    connection: UsageRefSchema,
    person: UsageRefSchema.nullable(),
    project: UsageRefSchema.nullable(),
    chatId: z.string().max(256).nullable(),
    runKind: z.string().max(16).nullable(),
    method: z.string().max(128),
    tool: z.string().max(256).nullable(),
    outcome: z.enum(['allowed', 'refused']),
    reason: z.string().max(64).nullable(),
  })
  .catchall(CanopyJsonValueSchema);
export type SharedConnectionUse = z.output<typeof SharedConnectionUseSchema>;

const UsageFilterOptionSchema = z
  .object({ id: z.string().min(1).max(128), name: z.string().max(512) })
  .catchall(CanopyJsonValueSchema);

export const SharedConnectionUsageListResultSchema = z
  .object({
    uses: z
      .array(SharedConnectionUseSchema)
      .max(SHARED_CONNECTION_USAGE_PAGE_LIMIT),
    nextCursor: z.string().max(64).nullable(),
    filters: z
      .object({
        connections: z.array(UsageFilterOptionSchema).max(1024),
        projects: z.array(UsageFilterOptionSchema).max(4096),
        people: z.array(UsageFilterOptionSchema).max(4096),
      })
      .catchall(CanopyJsonValueSchema),
  })
  .catchall(CanopyJsonValueSchema);
export type SharedConnectionUsageListResult = z.output<
  typeof SharedConnectionUsageListResultSchema
>;

export const SharedConnectionListResultSchema = z
  .object({
    organizationId: OrganizationIdSchema,
    connections: z.array(OrganizationConnectionSchema).max(512),
    catalog: z.array(SharedConnectionCatalogEntrySchema).max(1024).optional(),
    yours: z.array(SharedConnectionOwnSchema).max(512).optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type SharedConnectionListResult = z.output<
  typeof SharedConnectionListResultSchema
>;

export const SharedConnectionStartResultSchema = z
  .object({
    authorizationUrl: z.string().max(8192).optional(),
    signInPath: z.string().max(8192).optional(),
    connection: OrganizationConnectionSchema.optional(),
    connectionId: ConnectionIdSchema.optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type SharedConnectionStartResult = z.output<
  typeof SharedConnectionStartResultSchema
>;

export const SharedConnectionConnectParamsSchema = z.strictObject({
  organizationId: OrganizationIdSchema,
  serverKey: z.string().min(1).max(512),
  label: z.string().min(1).max(80).optional(),
  endpointUrl: z.string().min(1).max(2048).optional(),
  returnTo: z.string().min(1).max(2048).optional(),
  projectId: z.string().min(1).max(128).optional(),
  _meta: KeyedMetaSchema,
});

export const SharedConnectionReconnectParamsSchema = z.strictObject({
  organizationId: OrganizationIdSchema,
  connectionId: ConnectionIdSchema,
  returnTo: z.string().min(1).max(2048).optional(),
  _meta: KeyedMetaSchema,
});

export const SharedConnectionDisconnectParamsSchema = z.strictObject({
  organizationId: OrganizationIdSchema,
  connectionId: ConnectionIdSchema,
  _meta: KeyedMetaSchema,
});

export const SharedConnectionDisconnectResultSchema = z
  .object({ connection: OrganizationConnectionSchema })
  .catchall(CanopyJsonValueSchema);

export const SharedConnectionRemoveParamsSchema =
  SharedConnectionDisconnectParamsSchema;

export const SharedConnectionRemoveResultSchema = z
  .object({
    projects: z
      .array(
        z
          .object({ id: z.string().min(1).max(128), name: z.string().max(512) })
          .catchall(CanopyJsonValueSchema),
      )
      .max(2048),
  })
  .catchall(CanopyJsonValueSchema);

export const SHARED_CONNECTION_PROJECT_CHANGES_MAX = 2048;

export const SHARED_CONNECTION_PROJECT_USES_MAX = 2048;

export const SharedConnectionProjectsUpdateParamsSchema = z.strictObject({
  organizationId: OrganizationIdSchema,
  connectionId: ConnectionIdSchema,
  everyProject: z.boolean(),
  expectedEveryProject: z.boolean(),
  changes: z
    .array(
      z.strictObject({
        projectId: z.string().min(1).max(128),
        use: z.boolean(),
        using: z.boolean(),
      }),
    )
    .max(SHARED_CONNECTION_PROJECT_CHANGES_MAX),
  _meta: KeyedMetaSchema,
});

export const SharedConnectionProjectsUpdateResultSchema = z
  .object({ connection: OrganizationConnectionSchema })
  .catchall(CanopyJsonValueSchema);

export const ORGANIZATION_CONNECTION_CODES = [
  'core.integration.sharedConnection.notFound',
  'core.integration.sharedConnection.botUnavailable',
  'core.integration.sharedConnection.serverUnavailable',
] as const;

export const ORGANIZATION_CONNECTION_PROJECTS_CODES = [
  ...ORGANIZATION_CONNECTION_CODES,
  'core.integration.sharedConnection.changed',
  'core.integration.sharedConnection.tooMany',
] as const;

export const CORE_INTEGRATION_SHARED_CONNECTION_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.integration.sharedConnection.list': defineCanopyQuery({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_GRANTS.write],
      params: SharedConnectionListParamsSchema,
      result: SharedConnectionListResultSchema,
      error: inherentOperationErrorSchema(ORGANIZATION_CONNECTION_CODES),
    }),
    'core.integration.sharedConnection.usage.list': defineCanopyQuery({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_GRANTS.write],
      params: SharedConnectionUsageListParamsSchema,
      result: SharedConnectionUsageListResultSchema,
      error: inherentOperationErrorSchema(ORGANIZATION_CONNECTION_CODES),
    }),
    'core.integration.sharedConnection.tools': defineCanopyQuery({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_GRANTS.write],
      params: SharedConnectionToolsParamsSchema,
      result: SharedConnectionToolsResultSchema,
      error: inherentOperationErrorSchema(ORGANIZATION_CONNECTION_CODES),
    }),
  });

export const CORE_INTEGRATION_ORGANIZATION_CONNECTION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.integration.sharedConnection.connect': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_INTEGRATION_GRANTS.write],
      params: SharedConnectionConnectParamsSchema,
      result: SharedConnectionStartResultSchema,
      error: keyedOperationErrorSchema(ORGANIZATION_CONNECTION_CODES),
    }),
    'core.integration.sharedConnection.reconnect': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_INTEGRATION_GRANTS.write],
      params: SharedConnectionReconnectParamsSchema,
      result: SharedConnectionStartResultSchema,
      error: keyedOperationErrorSchema(ORGANIZATION_CONNECTION_CODES),
    }),
    'core.integration.sharedConnection.disconnect': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_INTEGRATION_GRANTS.write],
      params: SharedConnectionDisconnectParamsSchema,
      result: SharedConnectionDisconnectResultSchema,
      error: keyedOperationErrorSchema(ORGANIZATION_CONNECTION_CODES),
    }),
    'core.integration.sharedConnection.remove': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_INTEGRATION_GRANTS.write],
      params: SharedConnectionRemoveParamsSchema,
      result: SharedConnectionRemoveResultSchema,
      error: keyedOperationErrorSchema(ORGANIZATION_CONNECTION_CODES),
    }),
    'core.integration.sharedConnection.projects.update':
      defineCanopyInstruction({
        plane: 'core',
        domain: 'integration',
        version: 1,
        placement: 'core-only',
        idempotency: 'keyed',
        requiredGrants: [CORE_INTEGRATION_GRANTS.write],
        params: SharedConnectionProjectsUpdateParamsSchema,
        result: SharedConnectionProjectsUpdateResultSchema,
        error: keyedOperationErrorSchema(
          ORGANIZATION_CONNECTION_PROJECTS_CODES,
        ),
      }),
  });
