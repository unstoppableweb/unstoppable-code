import { z } from 'zod';
import { hostIdSchema } from './index';
import type { ModelCatalog } from '@canopy/protocol/models';
import type { CloudModelListOutput } from '../tools/cloud/cloud-model-list';
import type { CloudRepositoryListOutput } from '../tools/cloud/cloud-repository-list';

const connectedHostIdSchema = hostIdSchema.refine(
  (host) => host !== 'linux-managed',
);

export const hostModelListInputSchema = z.strictObject({
  host: z.string(),
  organizationId: z.uuid(),
  projectId: z.uuid().optional(),
});

export const connectedHostModelListInputSchema = z.strictObject({
  host: connectedHostIdSchema,
  projectId: z.uuid().optional(),
});

export const hostRepositoryListInputSchema = z.strictObject({
  host: z.string(),
  installationTargetId: z.uuid().optional(),
  query: z.string().max(100).optional(),
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.uuid().optional(),
});

const modelSchema = z.strictObject({
  host: hostIdSchema,
  modelId: z.string().min(1).max(1024),
  label: z.string().max(160),
  provider: z.string().max(128).nullable(),
  family: z.string().max(128).nullable(),
  familyLabel: z.string().max(160).nullable(),
  contextWindow: z.number().int().positive().nullable(),
  thinkingLevels: z.array(z.string().max(80)).max(32),
  fastMode: z.boolean(),
  libraryEligibility: z.enum(['available', 'locked']),
});

const connectedModelSchema = z.strictObject({
  host: connectedHostIdSchema,
  modelId: z.string().min(1).max(1024),
  label: z.string().max(160),
  provider: z.string().min(1).max(128),
  kind: z.enum(['model', 'agent']),
  available: z.boolean(),
  description: z.string().max(500).optional(),
  family: z.string().max(128).optional(),
  familyLabel: z.string().max(160).optional(),
  contextWindow: z.number().int().positive().optional(),
  thinkingLevels: z.array(z.string().max(80)).max(32).optional(),
  fastMode: z.boolean().optional(),
  libraryEligibility: z.enum(['available', 'locked']).optional(),
  isDefault: z.boolean().optional(),
});

export const hostModelListOutputSchema = z.strictObject({
  host: hostIdSchema,
  items: z.array(modelSchema).max(200),
  modelLibrary: z.enum([
    'unlocked',
    'needs_sign_in',
    'needs_sign_in_then_purchase',
    'needs_purchase',
  ]),
  defaultModelId: z.string().max(1024).nullable(),
  defaultModelBlocked: z.boolean(),
  defaultModelUnavailable: z.boolean(),
  defaultModelFallbackId: z.string().max(1024).nullable(),
  source: z.literal('live'),
  observationKind: z.literal('authority'),
  observedAt: z.iso.datetime(),
  repliedAt: z.null(),
});

export const connectedHostModelListOutputSchema = z.strictObject({
  host: connectedHostIdSchema,
  items: z.array(connectedModelSchema).max(200),
  source: z.literal('cached'),
});

const installationSchema = z.strictObject({
  host: hostIdSchema,
  installationTargetId: z.uuid(),
  accountLogin: z.string().min(1).max(80),
  accountType: z.enum(['User', 'Organization']),
  repositorySelection: z.enum(['all', 'selected']),
});

const repositorySchema = z.strictObject({
  host: hostIdSchema,
  repositoryId: z.uuid(),
  fullName: z.string().min(1).max(160),
  ownerLogin: z.string().min(1).max(80),
  name: z.string().min(1).max(100),
  private: z.boolean(),
  archived: z.boolean(),
  defaultBranch: z.string().max(100).nullable(),
  description: z.string().max(500).nullable(),
  updatedAt: z.iso.datetime().nullable(),
});

export const hostRepositoryListOutputSchema = z.strictObject({
  host: hostIdSchema,
  installations: z.array(installationSchema).max(100),
  selectedInstallationTargetId: z.uuid().nullable(),
  items: z.array(repositorySchema).max(100),
  nextCursor: z.uuid().nullable(),
  source: z.literal('live'),
  observationKind: z.literal('authority'),
  observedAt: z.iso.datetime(),
  repliedAt: z.null(),
});

export type HostModelListInput = z.infer<typeof hostModelListInputSchema>;
export type HostModelListOutput = z.infer<typeof hostModelListOutputSchema>;
export type ConnectedHostModelListInput = z.infer<
  typeof connectedHostModelListInputSchema
>;
export type ConnectedHostModelListOutput = z.infer<
  typeof connectedHostModelListOutputSchema
>;
export type HostRepositoryListInput = z.infer<
  typeof hostRepositoryListInputSchema
>;
export type HostRepositoryListOutput = z.infer<
  typeof hostRepositoryListOutputSchema
>;

export function projectHostModelList(
  result: CloudModelListOutput,
  host: string,
): HostModelListOutput {
  const validHost = hostIdSchema.parse(host);
  return hostModelListOutputSchema.parse({
    host: validHost,
    items: result.items.map((item) => ({
      host: validHost,
      modelId: item.modelId,
      label: item.label,
      provider: item.provider,
      family: item.family,
      familyLabel: item.familyLabel,
      contextWindow: item.contextWindow,
      thinkingLevels: item.thinkingLevels,
      fastMode: item.fastMode,
      libraryEligibility: item.libraryEligibility,
    })),
    modelLibrary: result.modelLibrary,
    defaultModelId: result.defaultModelId,
    defaultModelBlocked: result.defaultModelBlocked,
    defaultModelUnavailable: result.defaultModelUnavailable,
    defaultModelFallbackId: result.defaultModelFallbackId,
    source: result.source,
    observationKind: result.observationKind,
    observedAt: result.observedAt,
    repliedAt: result.repliedAt,
  });
}

export function projectConnectedHostModelList(
  availableModels: ModelCatalog,
  host: string,
): ConnectedHostModelListOutput {
  const validHost = connectedHostIdSchema.parse(host);
  return connectedHostModelListOutputSchema.parse({
    host: validHost,
    items: availableModels.map((model) => ({
      host: validHost,
      modelId: model.id,
      label: model.label,
      provider: model.provider,
      kind: model.kind,
      available: model.available,
      ...(model.description === undefined
        ? {}
        : { description: model.description }),
      ...(model.family === undefined ? {} : { family: model.family }),
      ...(model.familyLabel === undefined
        ? {}
        : { familyLabel: model.familyLabel }),
      ...(model.contextWindow === undefined
        ? {}
        : { contextWindow: model.contextWindow }),
      ...(model.supportedThinkingLevels === undefined
        ? model.thinkingLevels === undefined
          ? {}
          : { thinkingLevels: model.thinkingLevels }
        : { thinkingLevels: model.supportedThinkingLevels }),
      ...(model.supportsFastMode === undefined
        ? {}
        : { fastMode: model.supportsFastMode }),
      ...(model.libraryEligibility === undefined
        ? {}
        : { libraryEligibility: model.libraryEligibility }),
      ...(model.isDefault === undefined ? {} : { isDefault: model.isDefault }),
    })),
    source: 'cached',
  });
}

export function projectHostRepositoryList(
  result: CloudRepositoryListOutput,
  host: string,
): HostRepositoryListOutput {
  const validHost = hostIdSchema.parse(host);
  return hostRepositoryListOutputSchema.parse({
    host: validHost,
    installations: result.installations.map((installation) => ({
      host: validHost,
      installationTargetId: installation.installationTargetId,
      accountLogin: installation.accountLogin,
      accountType: installation.accountType,
      repositorySelection: installation.repositorySelection,
    })),
    selectedInstallationTargetId: result.selectedInstallationTargetId,
    items: result.items.map((item) => ({
      host: validHost,
      repositoryId: item.repositoryId,
      fullName: item.fullName,
      ownerLogin: item.ownerLogin,
      name: item.name,
      private: item.private,
      archived: item.archived,
      defaultBranch: item.defaultBranch,
      description: item.description,
      updatedAt: item.updatedAt,
    })),
    nextCursor: result.nextCursor,
    source: result.source,
    observationKind: result.observationKind,
    observedAt: result.observedAt,
    repliedAt: result.repliedAt,
  });
}
