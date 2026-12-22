import { HarnessCompatibilitySchema } from '../catalog/mcp-curated';
import { z } from 'zod';
import { MAX_ARCHIVE_RETENTION_DAYS } from '../../../archive-retention';
import {
  CHAT_THINKING_LEVELS,
  THINKING_LEVELS,
  THINKING_UI_LEVELS,
} from '../../../thinking';
import { CoreAgentPluginSelectionsSchema } from '../agentDefinitions/operations';
import { CoreModelHarnessSchema as harness } from '../model/harness-overrides';

const id = z.string().min(1).max(1024);
const ids = z.array(id).max(16384);
const provider = z.enum([...harness.options, 'ollama']);
const levels = z.array(z.enum(CHAT_THINKING_LEVELS));
const choice = z.strictObject({
  harness,
  provider,
  supportedThinkingLevels: levels.optional(),
  contextWindow: z.number().optional(),
  supportsImages: z.boolean().optional(),
  supportsFastMode: z.boolean().optional(),
  funding: z.enum(['ai-credits', 'org-gateway']).optional(),
});
const metadata = z.strictObject({
  id,
  label: z.string(),
  aliases: ids.optional(),
  canonicalModelId: id.optional(),
  description: z.string().optional(),
  showMoreOnly: z.boolean().optional(),
  provider,
  source: z.enum([...provider.options, 'ai-gateway']).optional(),
  harness: harness.optional(),
  harnessChoices: z.array(choice).optional(),
  funding: z.enum(['org-gateway', 'ai-credits']).optional(),
  gatewayPresetId: id.optional(),
  aiGatewayId: id.optional(),
  defaultAiGateway: z.boolean().optional(),
  supportedThinkingLevels: levels.optional(),
  thinkingLevels: z.array(z.enum(THINKING_UI_LEVELS)).optional(),
  supportsImages: z.boolean().optional(),
  supportsFastMode: z.boolean().optional(),
  family: z.string().optional(),
  familyLabel: z.string().optional(),
  vendor: z.string().optional(),
  contextWindow: z.number().optional(),
  sortOrder: z.number().optional(),
  extraChargeOnly: z.boolean().optional(),
  extraChargeMessage: z.string().optional(),
});
// Projection allowlist. Keep registry and billing observations off picker rows.
export const AdvisorPickerMetadataSchema = metadata
  .omit({ harnessChoices: true })
  .strip();

// Each discovery row lists at most one entry per harness or thinking level.
const discoveryLevels = levels.max(CHAT_THINKING_LEVELS.length).optional();
const discoveryChoice = choice.extend({
  supportedThinkingLevels: discoveryLevels,
});
const runtime = z.strictObject({
  available: z.boolean().optional(),
  supported: z.boolean().optional(),
  installed: z.boolean().optional(),
  enabled: z.union([z.boolean(), z.literal('unreadable')]).optional(),
});
const native = z.strictObject({ credential: z.boolean(), proxy: z.boolean() });

// Catalog owner revision 3. No preferences, native auth, account identifiers,
// credentials, instructions, Agent names or resolved defaults on this wire.
export const AppAdvisorDiscoverySchema = z.strictObject({
  models: z
    .array(
      metadata.extend({
        supportedThinkingLevels: discoveryLevels,
        thinkingLevels: z
          .array(z.enum(THINKING_UI_LEVELS))
          .max(THINKING_UI_LEVELS.length)
          .optional(),
        harnessChoices: z
          .array(discoveryChoice)
          .max(harness.options.length)
          .optional(),
        registry: provider,
        gatewayId: id.optional(),
        gatewayOnly: z.boolean(),
        routable: z.boolean(),
        blocked: z.boolean(),
        selectable: z.boolean(),
        identity: id.optional(),
        variantIdentity: id.optional(),
      }),
    )
    .max(16384),
  agents: z
    .array(
      z.strictObject({
        id,
        updatedAt: id,
        // Missing while inspection is pending. An empty list is a completed scan.
        harnesses: z.array(harness).max(6).optional(),
      }),
    )
    .max(4096),
  resourceContextEnabled: z.boolean(),
  modelRegistry: z.boolean(),
  gatewayCatalog: z.boolean(),
  agentModels: z.boolean(),
  ollamaEnabled: z.boolean(),
  preferencesUnconfirmed: z.boolean(),
  cursor: runtime,
  copilot: runtime,
  opencode: runtime,
  antigravity: z.boolean(),
  billing: z
    .strictObject({
      claude: native,
      codex: native,
      creditsEligible: z.boolean().optional(),
      guest: z.boolean(),
      personalGateway: ids,
      enforcedGateway: ids.optional(),
      codexAccountModels: ids.optional(),
    })
    .optional(),
});
export type AppAdvisorDiscovery = z.output<typeof AppAdvisorDiscoverySchema>;

const owner = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('personal') }),
  z.strictObject({
    kind: z.literal('organization'),
    organizationId: z.string(),
  }),
]);
const setup = z.enum([
  'ready',
  'unsupported_host',
  'not_installed',
  'disabled',
  'unavailable',
  'signed_out',
]);
const text = z.string();
const row = { name: text, description: text };
const catalog = z.strictObject({
  collections: z.array(
    z.strictObject({
      ...row,
      id,
      skillCount: z.number(),
      pluginCount: z.number(),
      mcpServerCount: z.number(),
    }),
  ),
  skills: z.array(
    z.strictObject({
      ...row,
      sourceId: id,
      skillName: id,
      source: text,
      builtIn: z.boolean().optional(),
    }),
  ),
  plugins: z.array(
    z.strictObject({
      ...row,
      harnessCompatibility: HarnessCompatibilitySchema.optional(),
      marketplaceId: id,
      pluginName: id,
      marketplaceName: text,
      claudeSupported: z.boolean(),
      codexSupported: z.boolean(),
    }),
  ),
  mcpServers: z.array(
    z.strictObject({
      serverId: id,
      configId: id,
      serverName: text,
      configName: text,
      description: text,
      transport: z.enum(['command', 'http']),
      connectionKind: z.literal('CURATED').optional(),
      accountIsDefault: z.boolean().optional(),
      connectionId: id.optional(),
      connectionState: z
        .enum(['connected', 'reauth_required', 'not_connected'])
        .optional(),
      connectionEnabled: z.boolean().optional(),
    }),
  ),
});
export const CoreAppAdvisorSettingsViewParamsSchema = z.strictObject({});
export const CoreAppAdvisorSettingsViewResultSchema = z.strictObject({
  model: id,
  thinkingLevel: z.enum(THINKING_LEVELS),
  pluginSelections: CoreAgentPluginSelectionsSchema,
  instructions: text,
  instructionsRevision: id,
  archiveRetentionDays: z
    .number()
    .int()
    .min(0)
    .max(MAX_ARCHIVE_RETENTION_DAYS)
    .nullable(),
  autoArchiveDays: z
    .number()
    .int()
    .min(1)
    .max(MAX_ARCHIVE_RETENTION_DAYS)
    .nullable(),
  projectAgentAccess: z.strictObject({
    mode: z.enum(['enabled', 'disabled', 'selected-owners']),
    selectedOwners: z.array(owner),
  }),
  projectAgentAccessOwnerOptions: z.array(
    z.strictObject({ owner, label: text }),
  ),
  modelScope: z.literal('default-bot').optional(),
  modelFallback: z
    .strictObject({
      storedModelLabel: text,
      inUseModelLabel: text.nullable(),
      status: z.enum(['unavailable', 'checking']),
      localModel: z.boolean(),
    })
    .optional(),
  availableModels: z.array(
    metadata.extend({
      kind: z.enum(['model', 'agent']),
      available: z.boolean(),
      isDefault: z.literal(true).optional(),
      unavailableReason: z.literal('base_model_unavailable').optional(),
      agentSelection: z
        .strictObject({
          preferredModel: id.optional(),
          supportedModels: z.array(
            z.strictObject({ modelId: id, harnesses: z.array(harness) }),
          ),
        })
        .optional(),
    }),
  ),
  providerAvailability: z.strictObject({
    claude: z.boolean().optional(),
    codex: z.boolean().optional(),
    ollama: z.boolean(),
    antigravity: z.boolean(),
    cursor: z.boolean().optional(),
    copilot: z.boolean().optional(),
    opencode: z.boolean().optional(),
    setup: z
      .strictObject({
        cursor: setup.optional(),
        copilot: setup.optional(),
        opencode: setup.optional(),
      })
      .optional(),
  }),
  pluginCatalog: catalog,
});
export type CoreAppAdvisorSettingsViewResult = z.output<
  typeof CoreAppAdvisorSettingsViewResultSchema
>;
