import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../../common';
import { CanopyJsonValueSchema } from '../../errors';
import { boundedRecord } from '../../bounded-record';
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
import { getShareablePluginRefKey } from '../../../plugins';
import type { ShareablePluginRef } from '../../../plugins';
import { IssueTrackerConnectionSchema } from '../integration/issue-tracker-provider-id';
import { CATALOG_GRANTS } from './operations';
import {
  GITHUB_ONLY_PLUGIN_REVISION,
  githubOnlyPluginRevision,
  PortablePluginRevisionSchema,
} from './plugin-reads';

export const CAPABILITY_SETUP_ITEM_LIMIT = 256;
export const CAPABILITY_SETUP_NAME_MAX_LENGTH = 512;
export const CAPABILITY_SETUP_DESCRIPTION_MAX_LENGTH = 4000;
export const CAPABILITY_SETUP_DISMISSED_RECOMMENDATION_LIMIT = 256;

const HostedIdSchema = z.string().min(1).max(128);
const OrganizationIdSchema = z.string().min(1).max(128);
const ProjectIdSchema = z.string().min(1).max(128);
const NameSchema = z.string().min(1).max(512);

const ShareablePluginSourceSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('builtin'), id: NameSchema }),
  z.strictObject({ type: z.literal('github'), repo: NameSchema }),
]);

const SetupSkillRefSchema = z.strictObject({
  type: z.literal('skill'),
  source: ShareablePluginSourceSchema,
  skill_name: NameSchema,
});

const SetupCodexPluginRefSchema = z.strictObject({
  type: z.literal('codex_plugin'),
  marketplace: z.strictObject({
    type: z.literal('codex-builtin'),
    id: NameSchema,
  }),
  plugin_name: NameSchema,
});

export const CapabilitySetupUnpinnedShareablePluginRefSchema =
  z.discriminatedUnion('type', [
    SetupSkillRefSchema,
    z.strictObject({
      type: z.literal('plugin'),
      marketplace: ShareablePluginSourceSchema,
      plugin_name: NameSchema,
    }),
    z.strictObject({
      type: z.literal('claude_plugin'),
      marketplace: ShareablePluginSourceSchema,
      plugin_name: NameSchema,
    }),
    SetupCodexPluginRefSchema,
  ]);

export const CapabilitySetupShareablePluginRefSchema = z.discriminatedUnion(
  'type',
  [
    SetupSkillRefSchema,
    z
      .strictObject({
        type: z.literal('plugin'),
        marketplace: ShareablePluginSourceSchema,
        plugin_name: NameSchema,
        revision: PortablePluginRevisionSchema,
      })
      .refine(githubOnlyPluginRevision, GITHUB_ONLY_PLUGIN_REVISION),
    z
      .strictObject({
        type: z.literal('claude_plugin'),
        marketplace: ShareablePluginSourceSchema,
        plugin_name: NameSchema,
        revision: PortablePluginRevisionSchema,
      })
      .refine(githubOnlyPluginRevision, GITHUB_ONLY_PLUGIN_REVISION),
    SetupCodexPluginRefSchema,
  ],
);

export const CapabilitySetupItemRefSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('skill'), id: HostedIdSchema }),
  z.strictObject({ kind: z.literal('plugin'), id: HostedIdSchema }),
  z.strictObject({ kind: z.literal('agent'), id: HostedIdSchema }),
  z.strictObject({ kind: z.literal('pipeline'), id: HostedIdSchema }),
  z.strictObject({
    kind: z.literal('marketplacePlugin'),
    ref: CapabilitySetupShareablePluginRefSchema,
  }),
]);
export type CapabilitySetupItemRef = z.output<
  typeof CapabilitySetupItemRefSchema
>;

const ItemRefListSchema = z
  .array(CapabilitySetupItemRefSchema)
  .max(CAPABILITY_SETUP_ITEM_LIMIT);

export const CapabilitySetupConnectorRefSchema = z.strictObject({
  kind: z.literal('connector'),
  id: HostedIdSchema,
});
export type CapabilitySetupConnectorRef = z.output<
  typeof CapabilitySetupConnectorRefSchema
>;

const ConnectorRefListSchema = z
  .array(CapabilitySetupConnectorRefSchema)
  .max(CAPABILITY_SETUP_ITEM_LIMIT);

export const CAPABILITY_SETUP_CONNECTOR_TOOL_LIMIT = 512;

export const CapabilitySetupConnectorToolLimitSchema = z
  .array(z.string().min(1).max(256))
  .max(CAPABILITY_SETUP_CONNECTOR_TOOL_LIMIT);
export type CapabilitySetupConnectorToolLimit = z.output<
  typeof CapabilitySetupConnectorToolLimitSchema
>;

const ConnectorToolLimitsSchema = boundedRecord(
  z.record(HostedIdSchema, CapabilitySetupConnectorToolLimitSchema),
  CAPABILITY_SETUP_ITEM_LIMIT,
  'Too many connection limits.',
);

export const StoredProjectConnectorSetupSchema = z.strictObject({
  added: ConnectorRefListSchema,
  removed: ConnectorRefListSchema,
  limits: ConnectorToolLimitsSchema,
});
export type StoredProjectConnectorSetup = z.output<
  typeof StoredProjectConnectorSetupSchema
>;

export const StoredOrganizationConnectorDefaultsSchema = ConnectorRefListSchema;

export const CapabilitySetupConnectorItemSchema = z
  .object({
    ref: CapabilitySetupConnectorRefSchema,
    name: z.string().max(CAPABILITY_SETUP_NAME_MAX_LENGTH),
    serverKey: z.string().max(CAPABILITY_SETUP_NAME_MAX_LENGTH),
    configId: z.string().max(CAPABILITY_SETUP_NAME_MAX_LENGTH).optional(),
    identityKind: z.enum(['user', 'bot']),
    status: z.enum(['pending', 'connected', 'needsSignIn', 'disconnected']),
    connectedBy: z
      .object({ name: z.string().max(CAPABILITY_SETUP_NAME_MAX_LENGTH) })
      .catchall(CanopyJsonValueSchema)
      .nullable()
      .optional(),
    available: z.boolean(),
  })
  .catchall(CanopyJsonValueSchema);
export type CapabilitySetupConnectorItem = z.output<
  typeof CapabilitySetupConnectorItemSchema
>;

const ConnectorItemListSchema = z
  .array(CapabilitySetupConnectorItemSchema)
  .max(CAPABILITY_SETUP_ITEM_LIMIT * 4);

export const CAPABILITY_SETUP_SERVER_KEY_MAX_LENGTH = 64;
export const CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_NAME_MAX_LENGTH = 96;
export const CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LOGO_URL_MAX_LENGTH = 512;
export const CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LIMIT = 10;

export const CapabilitySetupRecommendedConnectorRefSchema = z.strictObject({
  kind: z.literal('recommendedConnector'),
  serverKey: z
    .string()
    .min(1)
    .max(CAPABILITY_SETUP_SERVER_KEY_MAX_LENGTH)
    .refine(
      (key) =>
        !Array.from(key).some((character) => {
          const code = character.charCodeAt(0);
          return code < 0x20 || code === 0x7f;
        }),
      'Unexpected control character',
    ),
});
export type CapabilitySetupRecommendedConnectorRef = z.output<
  typeof CapabilitySetupRecommendedConnectorRefSchema
>;

const RecommendedConnectorRefListSchema = z
  .array(CapabilitySetupRecommendedConnectorRefSchema)
  .max(CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LIMIT);

export const StoredProjectRecommendedConnectorSetupSchema = z.strictObject({
  added: RecommendedConnectorRefListSchema,
  removed: RecommendedConnectorRefListSchema,
});
export type StoredProjectRecommendedConnectorSetup = z.output<
  typeof StoredProjectRecommendedConnectorSetupSchema
>;

export const StoredOrganizationRecommendedConnectorsSchema =
  RecommendedConnectorRefListSchema;

export const CapabilitySetupRecommendedConnectorItemSchema = z
  .object({
    ref: CapabilitySetupRecommendedConnectorRefSchema,
    name: z
      .string()
      .max(CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_NAME_MAX_LENGTH),
    logoUrl: z
      .string()
      .max(CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LOGO_URL_MAX_LENGTH)
      .nullable(),
    desktopOnly: z.boolean(),
    available: z.boolean(),
  })
  .catchall(CanopyJsonValueSchema);
export type CapabilitySetupRecommendedConnectorItem = z.output<
  typeof CapabilitySetupRecommendedConnectorItemSchema
>;

const RecommendedConnectorItemListSchema = z
  .array(CapabilitySetupRecommendedConnectorItemSchema)
  .max(CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LIMIT);

export const CAPABILITY_SETUP_SUGGESTED_BOT_LIMIT = 20;
export const CAPABILITY_SETUP_SUGGESTED_BOT_TEXT_MAX_LENGTH = 200;
export const CAPABILITY_SETUP_SUGGESTED_BOT_CANDIDATE_LIMIT = 50;

export const CapabilitySetupSuggestedBotRefSchema = z.strictObject({
  kind: z.literal('suggestedBot'),
  botId: z.string().uuid(),
  shareVersion: z.number().int().min(1).max(2_147_483_647),
});
export type CapabilitySetupSuggestedBotRef = z.output<
  typeof CapabilitySetupSuggestedBotRefSchema
>;

const SuggestedBotIdListSchema = z
  .array(z.string().uuid())
  .max(CAPABILITY_SETUP_SUGGESTED_BOT_LIMIT);

const SuggestedBotRefListSchema = z
  .array(CapabilitySetupSuggestedBotRefSchema)
  .max(CAPABILITY_SETUP_SUGGESTED_BOT_LIMIT);

export const StoredOrganizationSuggestedBotsSchema = SuggestedBotRefListSchema;

export const CapabilitySetupSuggestedBotItemSchema = z
  .object({
    ref: CapabilitySetupSuggestedBotRefSchema,
    name: z.string().max(CAPABILITY_SETUP_SUGGESTED_BOT_TEXT_MAX_LENGTH),
    description: z
      .string()
      .max(CAPABILITY_SETUP_SUGGESTED_BOT_TEXT_MAX_LENGTH)
      .nullable(),
    contentHash: z.string().min(1).max(64),
  })
  .catchall(CanopyJsonValueSchema);
export type CapabilitySetupSuggestedBotItem = z.output<
  typeof CapabilitySetupSuggestedBotItemSchema
>;

const SuggestedBotItemListSchema = z
  .array(CanopyJsonValueSchema)
  .max(CAPABILITY_SETUP_SUGGESTED_BOT_LIMIT);

export const CapabilitySetupItemSchema = z
  .object({
    ref: CapabilitySetupItemRefSchema,
    name: z.string().max(CAPABILITY_SETUP_NAME_MAX_LENGTH),
    description: z
      .string()
      .max(CAPABILITY_SETUP_DESCRIPTION_MAX_LENGTH)
      .nullable(),
    sharedBy: z
      .object({ name: z.string().max(CAPABILITY_SETUP_NAME_MAX_LENGTH) })
      .catchall(CanopyJsonValueSchema)
      .nullable()
      .optional(),
    available: z.boolean(),
  })
  .catchall(CanopyJsonValueSchema);
export type CapabilitySetupItem = z.output<typeof CapabilitySetupItemSchema>;

const ItemListSchema = z
  .array(CapabilitySetupItemSchema)
  .max(CAPABILITY_SETUP_ITEM_LIMIT * 4);

export const CapabilitySetupItemSourceSchema = z.enum([
  'organization',
  'project',
]);
export type CapabilitySetupItemSource = z.output<
  typeof CapabilitySetupItemSourceSchema
>;

export const StoredProjectCapabilitySetupSchema = z.strictObject({
  version: z.literal(1),
  added: ItemRefListSchema,
  removed: ItemRefListSchema,
  dismissedRecommendations: z
    .array(z.string().min(1).max(1024))
    .max(CAPABILITY_SETUP_DISMISSED_RECOMMENDATION_LIMIT),
  connectors: StoredProjectConnectorSetupSchema.optional(),
});
export type StoredProjectCapabilitySetup = z.output<
  typeof StoredProjectCapabilitySetupSchema
>;

export const StoredOrganizationCapabilityDefaultsSchema = ItemRefListSchema;

export function capabilitySetupItemKey(ref: CapabilitySetupItemRef): string {
  if (ref.kind === 'marketplacePlugin') {
    const portable: ShareablePluginRef = ref.ref;
    try {
      return `marketplacePlugin:${getShareablePluginRefKey(portable)}`;
    } catch {
      return `marketplacePlugin:${JSON.stringify(portable)}`;
    }
  }
  return `${ref.kind}:${ref.id}`;
}

export function uniqueCapabilitySetupItemRefs<
  Ref extends CapabilitySetupItemRef,
>(refs: readonly Ref[]): Ref[] {
  const seen = new Set<string>();
  const out: Ref[] = [];
  for (const ref of refs) {
    const key = capabilitySetupItemKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out;
}

export interface ResolvedProjectCapabilityItem<
  Ref extends CapabilitySetupItemRef = CapabilitySetupItemRef,
> {
  readonly ref: Ref;
  readonly source: CapabilitySetupItemSource;
}

export function resolveProjectCapabilitySet<
  Ref extends CapabilitySetupItemRef,
>(input: {
  readonly organizationDefaults: readonly Ref[];
  readonly added: readonly Ref[];
  readonly removed: readonly CapabilitySetupItemRef[];
}): ResolvedProjectCapabilityItem<Ref>[] {
  const added = uniqueCapabilitySetupItemRefs(input.added);
  const addedKeys = new Set(added.map(capabilitySetupItemKey));
  const removedKeys = new Set(input.removed.map(capabilitySetupItemKey));
  const inherited = uniqueCapabilitySetupItemRefs(
    input.organizationDefaults,
  ).filter((ref) => {
    const key = capabilitySetupItemKey(ref);
    return !removedKeys.has(key) && !addedKeys.has(key);
  });
  return [
    ...inherited.map((ref) => ({ ref, source: 'organization' as const })),
    ...added.map((ref) => ({ ref, source: 'project' as const })),
  ];
}

export interface ResolvedProjectConnector {
  readonly ref: CapabilitySetupConnectorRef;
  readonly source: CapabilitySetupItemSource;
  readonly limit: CapabilitySetupConnectorToolLimit | null;
}

export function resolveProjectConnectorSet(input: {
  readonly organizationDefaults: readonly CapabilitySetupConnectorRef[];
  readonly setup: StoredProjectConnectorSetup | undefined;
}): ResolvedProjectConnector[] {
  const limits = input.setup?.limits ?? {};
  const added = uniqueConnectorRefs(input.setup?.added ?? []);
  const addedIds = new Set(added.map((ref) => ref.id));
  const removedIds = new Set((input.setup?.removed ?? []).map((ref) => ref.id));
  const limitOf = (
    ref: CapabilitySetupConnectorRef,
  ): CapabilitySetupConnectorToolLimit | null =>
    Object.prototype.hasOwnProperty.call(limits, ref.id)
      ? (limits[ref.id] ?? null)
      : null;
  const inherited = uniqueConnectorRefs(input.organizationDefaults).filter(
    (ref) => !removedIds.has(ref.id) && !addedIds.has(ref.id),
  );
  return [
    ...inherited.map((ref) => ({
      ref,
      source: 'organization' as const,
      limit: limitOf(ref),
    })),
    ...added.map((ref) => ({
      ref,
      source: 'project' as const,
      limit: limitOf(ref),
    })),
  ];
}

export function uniqueConnectorRefs(
  refs: readonly CapabilitySetupConnectorRef[],
): CapabilitySetupConnectorRef[] {
  const seen = new Set<string>();
  return refs.filter((ref) => {
    if (seen.has(ref.id)) return false;
    seen.add(ref.id);
    return true;
  });
}

export function uniqueRecommendedConnectorRefs(
  refs: readonly CapabilitySetupRecommendedConnectorRef[],
): CapabilitySetupRecommendedConnectorRef[] {
  const seen = new Set<string>();
  return refs.filter((ref) => {
    if (seen.has(ref.serverKey)) return false;
    seen.add(ref.serverKey);
    return true;
  });
}

export interface ResolvedProjectRecommendedConnector {
  readonly ref: CapabilitySetupRecommendedConnectorRef;
  readonly source: CapabilitySetupItemSource;
}

export function resolveProjectRecommendedConnectorSet(input: {
  readonly organizationDefaults: readonly CapabilitySetupRecommendedConnectorRef[];
  readonly setup: StoredProjectRecommendedConnectorSetup | undefined;
}): ResolvedProjectRecommendedConnector[] {
  const added = uniqueRecommendedConnectorRefs(input.setup?.added ?? []);
  const addedKeys = new Set(added.map((ref) => ref.serverKey));
  const removedKeys = new Set(
    (input.setup?.removed ?? []).map((ref) => ref.serverKey),
  );
  const inherited = uniqueRecommendedConnectorRefs(
    input.organizationDefaults,
  ).filter(
    (ref) => !removedKeys.has(ref.serverKey) && !addedKeys.has(ref.serverKey),
  );
  return [
    ...inherited.map((ref) => ({ ref, source: 'organization' as const })),
    ...added.map((ref) => ({ ref, source: 'project' as const })),
  ];
}

const SETUP_CODES = [
  'core.catalog.capabilitySetup.revisionConflict',
  'core.catalog.capabilitySetup.notFound',
  'core.catalog.capabilitySetup.invalidItem',
] as const;

const RELAYED_SETUP_CODES = [
  ...SETUP_CODES,
  'core.catalog.capabilitySetup.hostUnattached',
  'core.catalog.capabilitySetup.accountMismatch',
] as const;

export const CatalogSuggestedBotsHideParamsSchema = z.strictObject({
  organizationId: OrganizationIdSchema,
  botId: z.string().uuid(),
  hidden: z.boolean(),
  expectedAccountId: z.string().min(1).max(256).optional(),
  _meta: CanopyRequestMetadataSchema.extend({
    idempotencyKey: z.string().min(1).max(512),
  }),
});
const SUGGESTED_BOTS_HIDE_CODES = [
  ...SETUP_CODES,
  'core.catalog.suggestedBots.hostUnattached',
  'core.catalog.suggestedBots.accountMismatch',
] as const;

export type CatalogSuggestedBotsHideParams = z.output<
  typeof CatalogSuggestedBotsHideParamsSchema
>;

export const CatalogSuggestedBotsHideResultSchema = z
  .object({
    organizationId: OrganizationIdSchema,
    botId: z.string().uuid(),
    hidden: z.boolean(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogSuggestedBotsHideResult = z.output<
  typeof CatalogSuggestedBotsHideResultSchema
>;

export const CatalogOrganizationDefaultsGetParamsSchema = z.strictObject({
  organizationId: OrganizationIdSchema,
});

export const CatalogOrganizationDefaultsGetResultSchema = z
  .object({
    organizationId: OrganizationIdSchema,
    revision: z.number().int().min(0),
    items: ItemListSchema,
    candidates: ItemListSchema,
    canEdit: z.boolean(),
    connectors: z
      .object({
        items: ConnectorItemListSchema,
        candidates: ConnectorItemListSchema,
      })
      .catchall(CanopyJsonValueSchema)
      .optional(),
    recommendedConnectors: z
      .object({
        items: RecommendedConnectorItemListSchema,
      })
      .catchall(CanopyJsonValueSchema)
      .optional(),
    suggestedBots: z
      .object({
        items: SuggestedBotItemListSchema,
        candidates: z
          .array(CanopyJsonValueSchema)
          .max(CAPABILITY_SETUP_SUGGESTED_BOT_CANDIDATE_LIMIT),
        hiddenBotIds: SuggestedBotIdListSchema.optional(),
      })
      .catchall(CanopyJsonValueSchema)
      .optional(),
    issueTracker: IssueTrackerConnectionSchema.nullable()
      .optional()
      .describe(
        'The issue tracker projects use unless they chose their own; null is Automatic.',
      ),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogOrganizationDefaultsGetResult = z.output<
  typeof CatalogOrganizationDefaultsGetResultSchema
>;

export const CatalogOrganizationDefaultsUpdateParamsSchema = z.strictObject({
  organizationId: OrganizationIdSchema,
  expectedRevision: z.number().int().min(0),
  items: ItemRefListSchema,
  connectors: ConnectorRefListSchema.optional(),
  recommendedConnectors: RecommendedConnectorRefListSchema.optional(),
  suggestedBots: SuggestedBotRefListSchema.optional(),
  issueTracker: IssueTrackerConnectionSchema.nullable()
    .optional()
    .describe('Null clears the default. Leave it out to keep what is saved.'),
  _meta: CanopyRequestMetadataSchema.extend({
    idempotencyKey: z.string().min(1).max(512),
  }),
});

export const CatalogOrganizationDefaultsUpdateResultSchema = z
  .object({
    organizationId: OrganizationIdSchema,
    revision: z.number().int().min(0),
    items: ItemListSchema,
    connectors: z
      .object({ items: ConnectorItemListSchema })
      .catchall(CanopyJsonValueSchema)
      .optional(),
    recommendedConnectors: z
      .object({ items: RecommendedConnectorItemListSchema })
      .catchall(CanopyJsonValueSchema)
      .optional(),
    suggestedBots: z
      .object({ items: SuggestedBotItemListSchema })
      .catchall(CanopyJsonValueSchema)
      .optional(),
    issueTracker: IssueTrackerConnectionSchema.nullable().optional(),
  })
  .catchall(CanopyJsonValueSchema);

export const CatalogProjectSetupGetParamsSchema = z.strictObject({
  projectId: ProjectIdSchema,
});

export const CatalogProjectSetupItemSchema = z
  .object({
    item: CapabilitySetupItemSchema,
    source: CapabilitySetupItemSourceSchema,
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogProjectSetupItem = z.output<
  typeof CatalogProjectSetupItemSchema
>;

export const CatalogProjectConnectorSetupItemSchema = z
  .object({
    item: CapabilitySetupConnectorItemSchema,
    source: CapabilitySetupItemSourceSchema,
    limit: CapabilitySetupConnectorToolLimitSchema.nullable(),
  })
  .catchall(CanopyJsonValueSchema);

export const CatalogProjectConnectorSetupSchema = z
  .object({
    organizationDefaults: ConnectorItemListSchema,
    added: ConnectorItemListSchema,
    removed: ConnectorRefListSchema,
    limits: ConnectorToolLimitsSchema,
    effective: z
      .array(CatalogProjectConnectorSetupItemSchema)
      .max(CAPABILITY_SETUP_ITEM_LIMIT * 2),
    candidates: ConnectorItemListSchema,
    canEdit: z.boolean(),
    canUse: z.boolean().optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogProjectConnectorSetup = z.output<
  typeof CatalogProjectConnectorSetupSchema
>;

export const CatalogProjectRecommendedConnectorSetupItemSchema = z
  .object({
    ref: CapabilitySetupRecommendedConnectorRefSchema,
    source: CapabilitySetupItemSourceSchema,
  })
  .catchall(CanopyJsonValueSchema);

export const CatalogProjectRecommendedConnectorSetupSchema = z
  .object({
    organizationDefaults: RecommendedConnectorItemListSchema,
    added: RecommendedConnectorItemListSchema,
    removed: RecommendedConnectorRefListSchema,
    effective: z
      .array(CatalogProjectRecommendedConnectorSetupItemSchema)
      .max(CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LIMIT * 2),
    canEdit: z.boolean(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogProjectRecommendedConnectorSetup = z.output<
  typeof CatalogProjectRecommendedConnectorSetupSchema
>;

export const CatalogProjectIssueTrackerSetupSchema = z
  .object({
    chosen: IssueTrackerConnectionSchema.nullable().describe(
      "The project's own choice; null is the organization default.",
    ),
    organizationDefault: IssueTrackerConnectionSchema.nullable(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogProjectIssueTrackerSetup = z.output<
  typeof CatalogProjectIssueTrackerSetupSchema
>;

export const CatalogProjectSetupGetResultSchema = z
  .object({
    projectId: ProjectIdSchema,
    organizationId: OrganizationIdSchema,
    revision: z.number().int().min(0),
    organizationDefaultsRevision: z.number().int().min(0),
    organizationDefaults: ItemListSchema,
    added: ItemListSchema,
    removed: ItemRefListSchema,
    dismissedRecommendations: z.array(z.string()).max(1024),
    effective: z
      .array(CatalogProjectSetupItemSchema)
      .max(CAPABILITY_SETUP_ITEM_LIMIT * 2),
    canEdit: z.boolean(),
    connectors: CatalogProjectConnectorSetupSchema.optional(),
    recommendedConnectors:
      CatalogProjectRecommendedConnectorSetupSchema.optional(),
    issueTracker: CatalogProjectIssueTrackerSetupSchema.optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogProjectSetupGetResult = z.output<
  typeof CatalogProjectSetupGetResultSchema
>;

export const CatalogProjectSetupUpdateParamsSchema = z.strictObject({
  projectId: ProjectIdSchema,
  expectedRevision: z.number().int().min(0),
  added: ItemRefListSchema,
  removed: ItemRefListSchema,
  dismissedRecommendations: z
    .array(z.string().min(1).max(1024))
    .max(CAPABILITY_SETUP_DISMISSED_RECOMMENDATION_LIMIT),
  connectors: StoredProjectConnectorSetupSchema.optional(),
  recommendedConnectors:
    StoredProjectRecommendedConnectorSetupSchema.optional(),
  issueTracker: IssueTrackerConnectionSchema.nullable()
    .optional()
    .describe(
      'Null follows the organization default. Leave it out to keep what is saved.',
    ),
  _meta: CanopyRequestMetadataSchema.extend({
    idempotencyKey: z.string().min(1).max(512),
  }),
});

export const CatalogProjectSetupUpdateResultSchema =
  CatalogProjectSetupGetResultSchema;

export const CORE_CATALOG_CAPABILITY_SETUP_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.organizationDefaults.get': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogOrganizationDefaultsGetParamsSchema,
      result: CatalogOrganizationDefaultsGetResultSchema,
      error: inherentOperationErrorSchema(RELAYED_SETUP_CODES),
    }),
    'core.catalog.projectSetup.get': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogProjectSetupGetParamsSchema,
      result: CatalogProjectSetupGetResultSchema,
      error: inherentOperationErrorSchema(RELAYED_SETUP_CODES),
    }),
  });

export const CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.organizationDefaults.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogOrganizationDefaultsUpdateParamsSchema,
      result: CatalogOrganizationDefaultsUpdateResultSchema,
      error: keyedOperationErrorSchema(RELAYED_SETUP_CODES),
    }),
    'core.catalog.suggestedBots.hide': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogSuggestedBotsHideParamsSchema,
      result: CatalogSuggestedBotsHideResultSchema,
      error: keyedOperationErrorSchema(SUGGESTED_BOTS_HIDE_CODES),
    }),
    'core.catalog.projectSetup.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogProjectSetupUpdateParamsSchema,
      result: CatalogProjectSetupUpdateResultSchema,
      error: keyedOperationErrorSchema(RELAYED_SETUP_CODES),
    }),
  });
