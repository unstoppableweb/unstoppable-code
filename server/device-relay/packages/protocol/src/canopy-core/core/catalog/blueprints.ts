import { z } from 'zod';

import type { PipelinePackageEnvironmentRequirement } from '../../../pipelines';
import type { ShareablePluginRef } from '../../../plugins';
import type { ProjectStartPage } from '../../../start-page';
import type { SharedWorkspaceTemplateDocument } from '../../../workspace-templates';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import { CATALOG_GRANTS } from './operations';

// ---------------------------------------------------------------------------
// Curated Cowork blueprint catalog (CAN-9199 S38).
//
// Public, credential-free cloud fetch + local cache served from core-daemon.
// Keep tuple literals local (type-checked against the shared protocol types)
// so loading `@canopy/protocol/canopy-core` never pulls CJS runtime requires
// into ESM test loaders (CAN-6351).
// ---------------------------------------------------------------------------

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONTENT_HASH_PATTERN = /^[0-9a-f]{64}$/;

const REQUIREMENT_KINDS = [
  'connector',
  'mcp',
  'model',
  'command',
  'runtime',
] as const satisfies readonly PipelinePackageEnvironmentRequirement['kind'][];

const BlueprintShareablePluginSourceSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('builtin'),
    id: z.string().min(1),
  }),
  z.strictObject({
    type: z.literal('github'),
    repo: z.string().min(1),
  }),
]);

const BlueprintShareablePluginRefSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('skill'),
    source: BlueprintShareablePluginSourceSchema,
    skill_name: z.string().min(1),
  }),
  z.strictObject({
    type: z.literal('plugin'),
    marketplace: BlueprintShareablePluginSourceSchema,
    plugin_name: z.string().min(1),
  }),
  z.strictObject({
    type: z.literal('claude_plugin'),
    marketplace: BlueprintShareablePluginSourceSchema,
    plugin_name: z.string().min(1),
  }),
  z.strictObject({
    type: z.literal('codex_plugin'),
    marketplace: z.strictObject({
      type: z.literal('codex-builtin'),
      id: z.string().min(1),
    }),
    plugin_name: z.string().min(1),
  }),
]);

const BlueprintCustomSkillSchema = z.strictObject({
  clientKey: z.string().min(1),
  name: z.string().min(1),
  rawSkill: z.string(),
});

const BlueprintStarterPromptSchema = z.strictObject({
  id: z.string().min(1),
  text: z.string().min(1),
});

const BlueprintMcpServerRefSchema = z.strictObject({
  serverId: z.string().min(1),
  configId: z.string().min(1),
});

const BlueprintStartPageSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('file'),
    repoId: z.string().min(1).optional(),
    path: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal('url'),
    url: z.string().min(1),
  }),
]);

export const CatalogBlueprintDocumentSchema = z.strictObject({
  version: z.literal(2),
  name: z.string().min(1),
  description: z.string(),
  color: z.string().optional(),
  instructions: z.string(),
  plugins: z.array(BlueprintShareablePluginRefSchema),
  customSkills: z.array(BlueprintCustomSkillSchema),
  starterPrompts: z.array(BlueprintStarterPromptSchema),
  mcpServerRefs: z.array(BlueprintMcpServerRefSchema).optional(),
  startPage: BlueprintStartPageSchema.optional(),
});

export const CatalogBlueprintEnvironmentRequirementSchema = z.strictObject({
  id: z.string(),
  kind: z.enum(REQUIREMENT_KINDS),
  displayName: z.string(),
  required: z.boolean(),
  affectedSteps: z.array(
    z.strictObject({
      jobId: z.string(),
      stepId: z.string(),
    }),
  ),
  setupHint: z.string(),
});

export const CatalogBlueprintEntrySchema = z.strictObject({
  externalId: z.string().regex(UUID_PATTERN),
  contentHash: z.string().regex(CONTENT_HASH_PATTERN),
  document: CatalogBlueprintDocumentSchema,
  requirements: z
    .array(CatalogBlueprintEnvironmentRequirementSchema)
    .optional(),
});
export type CatalogBlueprintEntry = z.output<
  typeof CatalogBlueprintEntrySchema
>;

// Compile-time equivalence checks against the shared protocol types.
type AssertAssignable<To, From extends To> = [To, From];
type _CheckPluginRef = AssertAssignable<
  ShareablePluginRef,
  z.output<typeof BlueprintShareablePluginRefSchema>
>;
type _CheckStartPage = AssertAssignable<
  ProjectStartPage,
  z.output<typeof BlueprintStartPageSchema>
>;
type _CheckDocument = AssertAssignable<
  SharedWorkspaceTemplateDocument,
  z.output<typeof CatalogBlueprintDocumentSchema>
>;
type _CheckRequirement = AssertAssignable<
  PipelinePackageEnvironmentRequirement,
  z.output<typeof CatalogBlueprintEnvironmentRequirementSchema>
>;
type _CheckProtocolDocumentToWire = AssertAssignable<
  z.output<typeof CatalogBlueprintDocumentSchema>,
  SharedWorkspaceTemplateDocument
>;
type _CheckProtocolRequirementToWire = AssertAssignable<
  z.output<typeof CatalogBlueprintEnvironmentRequirementSchema>,
  PipelinePackageEnvironmentRequirement
>;
export type _CatalogBlueprintSchemaAssertions = [
  _CheckPluginRef,
  _CheckStartPage,
  _CheckDocument,
  _CheckRequirement,
  _CheckProtocolDocumentToWire,
  _CheckProtocolRequirementToWire,
];

export const CatalogBlueprintListParamsSchema = z.strictObject({
  /**
   * When true, return any valid cached snapshot (including a stale one) without
   * triggering a cloud refresh. Used by curated blueprint seed verification so
   * creation stays aligned with what the picker displayed.
   */
  allowStaleCache: z.boolean().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CatalogBlueprintListParams = z.output<
  typeof CatalogBlueprintListParamsSchema
>;

export const CatalogBlueprintRefreshParamsSchema = z.strictObject({
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CatalogBlueprintRefreshParams = z.output<
  typeof CatalogBlueprintRefreshParamsSchema
>;

export const CatalogBlueprintListResultSchema = z.strictObject({
  blueprints: z.array(CatalogBlueprintEntrySchema),
  /**
   * False only when nothing usable was cached AND the refresh could not reach
   * the cloud, so the empty list is "could not answer" rather than "verified
   * empty".
   */
  available: z.boolean(),
  /**
   * True when a list read fell back to a stale cached snapshot because the
   * cloud refresh failed. Callers such as startup prefetch use this to record
   * that refresh did not succeed while the picker still renders the stale cache.
   */
  staleFallback: z.boolean().optional(),
});
export type CatalogBlueprintListResult = z.output<
  typeof CatalogBlueprintListResultSchema
>;

const BLUEPRINT_ERROR_SCHEMA = inherentOperationErrorSchema([
  'core.catalog.blueprint.unavailable',
]);

// Private summaries never enter the curated catalog or its public cache.
export const SHARED_BLUEPRINT_READ_GRANT =
  'core.catalog.blueprint.shared.read' as const;
const identity = { id: z.string().min(1), name: z.string().nullable() };
const ownerFields = { ...identity, slug: z.string().nullable().optional() };
// Project the independently deployed Cloud response onto the desktop DTO.
const sharedBlueprint = z.object({
  externalId: z.string().min(1),
  sharePath: z.string().min(1),
  pinnedContentHash: z.string().regex(CONTENT_HASH_PATTERN),
  name: z.string(),
  description: z.string(),
  audience: z.enum(['PUBLIC', 'TEAM', 'ORGANIZATION']),
  owner: z.discriminatedUnion('type', [
    z.object({ type: z.literal('system') }),
    z.object({ type: z.literal('user'), ...ownerFields }),
    z.object({ type: z.literal('organization'), ...ownerFields }),
    z.object({
      type: z.literal('team'),
      ...ownerFields,
      organization: z.object(identity),
    }),
  ]),
  createdBy: z.object(identity),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const CORE_CATALOG_BLUEPRINT_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.blueprint.shared.list': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [SHARED_BLUEPRINT_READ_GRANT],
      params: z.strictObject({
        createdBy: z.enum(['me', 'anyone']).optional(),
        query: z.string().optional(),
        // Answer from account custody only, never calling Cloud: fails
        // unauthenticated on a confirmed expiry or sign-out, else unavailable.
        custodyOnly: z.literal(true).optional(),
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: z.object({ shares: z.array(sharedBlueprint) }),
      error: BLUEPRINT_ERROR_SCHEMA,
    }),
    'core.catalog.blueprint.list': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogBlueprintListParamsSchema,
      result: CatalogBlueprintListResultSchema,
      error: BLUEPRINT_ERROR_SCHEMA,
    }),
  });

export const CORE_CATALOG_BLUEPRINT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.blueprint.refresh': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogBlueprintRefreshParamsSchema,
      result: CatalogBlueprintListResultSchema,
      error: BLUEPRINT_ERROR_SCHEMA,
    }),
  });
