import { z } from 'zod';

import type {
  CuratedMcpAvailability,
  CuratedMcpRequiredConfigFieldKind,
  CuratedMcpTransport,
} from '../../../mcp-catalog';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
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
import { CanopyJsonValueSchema } from '../../errors';
import { inherentOperationErrorSchema } from '../shared';
import {
  CoreWorkspaceMcpAccountRefSchema,
  CoreWorkspaceMcpRefIdSchema,
} from '../workspace/guarded-commands';
import { CATALOG_GRANTS } from './operations';

// ---------------------------------------------------------------------------
// Curated MCP server catalog, remote logo resolution, catalog events, and
// desktop recommended-connector project adoption (CAN-3166 S11b).
// ---------------------------------------------------------------------------

const HarnessCompatibilityPartSchema = z.enum([
  'skills',
  'commands',
  'agents',
  'apps',
  'hooks',
  'mods',
  'mcpServers',
  'lspServers',
]);

const HarnessCompatibilityUnsupportedReasonSchema = z.enum([
  'no_content',
  'nothing_loadable',
  'app_only',
  'no_conversion',
  'provider_account_only',
]);

const HarnessCompatibilityResultSchema = z.discriminatedUnion('level', [
  z.strictObject({ level: z.literal('native') }),
  z.strictObject({ level: z.literal('full') }),
  z.strictObject({
    level: z.literal('partial'),
    missing: z.array(HarnessCompatibilityPartSchema).min(1),
  }),
  z.strictObject({
    level: z.literal('unsupported'),
    reason: HarnessCompatibilityUnsupportedReasonSchema,
  }),
]);

export const HarnessCompatibilitySchema = z.strictObject({
  version: z.number().int(),
  rulesVersion: z.number().int(),
  harnesses: z.strictObject({
    claude: HarnessCompatibilityResultSchema.optional(),
    codex: HarnessCompatibilityResultSchema.optional(),
    cursor: HarnessCompatibilityResultSchema.optional(),
    copilot: HarnessCompatibilityResultSchema.optional(),
    opencode: HarnessCompatibilityResultSchema.optional(),
  }),
});

// Worker request parameters require bounded lists. Preserve the existing
// result schema for catalog reads.
const [native, full, partial, unsupported] =
  HarnessCompatibilityResultSchema.options;
const compatibilityInput = z
  .discriminatedUnion('level', [
    native,
    full,
    partial.extend({
      missing: partial.shape.missing.max(
        HarnessCompatibilityPartSchema.options.length,
      ),
    }),
    unsupported,
  ])
  .optional();
export const HarnessCompatibilityInputSchema =
  HarnessCompatibilitySchema.extend({
    harnesses: z.strictObject({
      claude: compatibilityInput,
      codex: compatibilityInput,
      cursor: compatibilityInput,
      copilot: compatibilityInput,
      opencode: compatibilityInput,
    }),
  });

const CuratedMcpOAuthHintsSchema = z.strictObject({
  authorizationUrl: z.string().optional(),
  tokenUrl: z.string().optional(),
  scopes: z.array(z.string()).optional(),
  audience: z.string().optional(),
  usePkce: z.boolean().optional(),
  clientId: z.string().optional(),
  callbackPort: z.number().int().min(1).max(65_535).optional(),
});

// Keep tuple literals local (type-checked against `../../../mcp-catalog`) so
// loading `@canopy/protocol/canopy-core` never triggers a runtime CJS require
// of `packages/protocol/src/mcp-catalog/index.ts` alongside ESM test loaders
// (CAN-6351).
const CURATED_MCP_TRANSPORTS = [
  'http',
] as const satisfies readonly CuratedMcpTransport[];
const CURATED_MCP_AVAILABILITIES = [
  'desktop',
] as const satisfies readonly CuratedMcpAvailability[];
const CURATED_MCP_REQUIRED_CONFIG_FIELD_KINDS = [
  'oauth-client-id',
  'oauth-client-secret',
] as const satisfies readonly CuratedMcpRequiredConfigFieldKind[];

const CuratedMcpRequiredConfigFieldSchema = z.strictObject({
  kind: z.enum(CURATED_MCP_REQUIRED_CONFIG_FIELD_KINDS),
  sourceUrl: z.string().optional(),
});

const CuratedMcpUrlOptionSchema = z.strictObject({
  url: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
});

const CuratedMcpProviderConnectorSchema = z.strictObject({
  providers: z.array(z.enum(['claude', 'codex'])),
  claudeConnectorName: z.string().optional(),
  codexConnectorId: z.string().optional(),
});

export const CuratedMcpServerEntrySchema = z.strictObject({
  harnessCompatibility: HarnessCompatibilitySchema.optional(),
  key: z.string().min(1),
  name: z.string().min(1),
  shortDescription: z.string(),
  longDescription: z.string().optional(),
  tryNowPrompt: z.string().optional(),
  logoUrl: z.string().optional(),
  url: z.string().min(1),
  transport: z.enum(CURATED_MCP_TRANSPORTS),
  oauthHints: CuratedMcpOAuthHintsSchema.optional(),
  platformOAuth: z.boolean().optional(),
  requiredConfigFields: z.array(CuratedMcpRequiredConfigFieldSchema).optional(),
  urlOptions: z.array(CuratedMcpUrlOptionSchema).optional(),
  setupInstructions: z.string().optional(),
  authorName: z.string().optional(),
  authorUrl: z.string().optional(),
  docsUrl: z.string().optional(),
  supportUrl: z.string().optional(),
  privacyPolicyUrl: z.string().optional(),
  categories: z.array(z.string()),
  popular: z.boolean(),
  recommended: z.boolean().optional(),
  sortOrder: z.number(),
  providerConnector: CuratedMcpProviderConnectorSchema.optional(),
  availability: z.enum(CURATED_MCP_AVAILABILITIES).optional(),
  updatedAt: z.string(),
});

export const CatalogMcpCuratedListParamsSchema = z.strictObject({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CatalogMcpCuratedRefreshParamsSchema = z.strictObject({
  _meta: CanopyRequestMetadataSchema.optional(),
});

export const CatalogMcpCuratedListResultSchema = z.strictObject({
  version: z.number().int().min(1),
  servers: z.array(CuratedMcpServerEntrySchema),
});
export type CatalogMcpCuratedListResult = z.output<
  typeof CatalogMcpCuratedListResultSchema
>;

export const CatalogMcpRemoteImageResolveParamsSchema = z.strictObject({
  url: z.string().max(4096),
  enhanced: z.boolean().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CatalogMcpRemoteImageResolveParams = z.output<
  typeof CatalogMcpRemoteImageResolveParamsSchema
>;

export const CatalogMcpRemoteImageResolveResultSchema = z
  .object({
    dataUrl: z.string().nullable(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogMcpRemoteImageResolveResult = z.output<
  typeof CatalogMcpRemoteImageResolveResultSchema
>;

const ConfigIdSchema = z.string().min(1).max(256).regex(/\S/);

/**
 * Schema revision 2 of `core.catalog.recommendedConnectors.useHere`
 * (CAN-10590): no wire change. A core advertising it resolves legacy
 * `account:<connectionId>` MCP refs in the project's stored defaults itself,
 * from its own account MCP list, for a call whose
 * `_meta.expectedCloudAccountId` names the account, before it decides the
 * add; its client then sends every add instead of deciding a legacy one on
 * its own read. Without the key, or with the list unavailable, such a
 * project answers `unresolved` as before. Only the desktop daemon advertises
 * it.
 */
export const CATALOG_RECOMMENDED_CONNECTORS_USE_HERE_ACCOUNT_MCP_REFS_REVISION = 2;

export const CatalogRecommendedConnectorsUseHereParamsSchema = z.strictObject({
  accountKey: z
    .string()
    .length(64)
    .regex(/^[a-f0-9]{64}$/),
  projectId: z.string().min(1).max(256),
  ref: CoreWorkspaceMcpAccountRefSchema,
  replaceConfigIds: z.array(CoreWorkspaceMcpRefIdSchema).max(64),
  expectedOwner: z.strictObject({
    organizationId: ConfigIdSchema,
    projectId: ConfigIdSchema,
  }),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CatalogRecommendedConnectorsUseHereParams = z.output<
  typeof CatalogRecommendedConnectorsUseHereParamsSchema
>;

export const CatalogRecommendedConnectorsUseHereResultSchema = z
  .object({
    outcome: z.enum([
      'added',
      'skipped',
      'unchanged',
      'excluded',
      'unresolved',
    ]),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogRecommendedConnectorsUseHereResult = z.output<
  typeof CatalogRecommendedConnectorsUseHereResultSchema
>;

const EventIdSchema = z.string().min(1).max(512);
const DeviceServerIdSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-f0-9-]+$/);

export const CatalogMcpCuratedEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});
export const CatalogMcpCuratedEventsOpenResultSchema = z.strictObject({
  subscriptionId: EventIdSchema,
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});
export const CatalogMcpCuratedEventsItemSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('curatedRefreshed') }),
  z.strictObject({
    kind: z.literal('serverRemoved'),
    serverId: DeviceServerIdSchema,
  }),
  z.strictObject({
    kind: z.literal('authChanged'),
    serverIds: z.array(DeviceServerIdSchema).max(256),
  }),
]);
export type CatalogMcpCuratedEventsItem = z.output<
  typeof CatalogMcpCuratedEventsItemSchema
>;

const CURATED_ERROR_SCHEMA = inherentOperationErrorSchema([
  'core.catalog.mcpServer.curatedUnavailable',
]);
const USE_HERE_ERROR_SCHEMA = inherentOperationErrorSchema([
  'core.catalog.recommendedConnectors.notFound',
  'core.catalog.recommendedConnectors.notInForce',
  'core.catalog.recommendedConnectors.notEditor',
  /** CAN-9911: no workspace plugins host here; nothing was written. */
  'core.catalog.recommendedConnectors.hostUnattached',
]);

export const CatalogMcpCuratedEventsEndSchema = CanopyStreamEndSchema.extend({
  error: CURATED_ERROR_SCHEMA.nullable(),
});

export const CORE_CATALOG_MCP_CURATED_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.mcpServer.curated.list': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogMcpCuratedListParamsSchema,
      result: CatalogMcpCuratedListResultSchema,
      error: CURATED_ERROR_SCHEMA,
    }),
    'core.catalog.mcpServer.remoteImage.resolve': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogMcpRemoteImageResolveParamsSchema,
      result: CatalogMcpRemoteImageResolveResultSchema,
      error: CURATED_ERROR_SCHEMA,
    }),
  });

export const CORE_CATALOG_MCP_CURATED_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.mcpServer.curated.refresh': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogMcpCuratedRefreshParamsSchema,
      result: CatalogMcpCuratedListResultSchema,
      error: CURATED_ERROR_SCHEMA,
    }),
    'core.catalog.recommendedConnectors.useHere': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogRecommendedConnectorsUseHereParamsSchema,
      result: CatalogRecommendedConnectorsUseHereResultSchema,
      error: USE_HERE_ERROR_SCHEMA,
    }),
  });

export const CORE_CATALOG_MCP_CURATED_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.catalog.mcpServer.curated.events': defineCanopyStream({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogMcpCuratedEventsParamsSchema,
      openResult: CatalogMcpCuratedEventsOpenResultSchema,
      item: CatalogMcpCuratedEventsItemSchema,
      end: CatalogMcpCuratedEventsEndSchema,
      error: CURATED_ERROR_SCHEMA,
    }),
  });
