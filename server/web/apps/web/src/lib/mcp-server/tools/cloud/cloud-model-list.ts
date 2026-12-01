import { Buffer } from 'node:buffer';
import { z } from 'zod';
import { assertCloudWorkOwner } from '@/lib/cloud/cloud-work-owner';
import {
  CloudOwnerOrganizationNotFoundError,
  resolveCloudWorkspaceOwnerOrganization,
} from '@/lib/cloud/cloud-service';
import { loadCloudModelCatalogForUser } from '@/lib/cloud/model-catalog';
import {
  verifiedWorkOwnerForWorkspace,
  WorkOwnerRefusedError,
  type VerifiedWorkOwner,
} from '@/lib/work-owner/verified-work-owner';
import { resolvePolicyOwner } from '@/lib/model-policy/model-policy-service';
import { isModelLibraryRequiresPurchaseForBrowserUser } from '@/lib/feature-flags/model-library';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { createModelLibraryAccessResolver } from '@/lib/billing/model-library-access';
import { prisma } from '@/lib/prisma';
import { type ToolServiceOutcome } from '../../define-tool';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  authorityReadMetadata,
  cloudSafeName,
  mapCloudReadError,
  resolveCloudOrganization,
  resolveCloudProject,
} from './common';
import { organizationIdSchema } from '../org/common';

const MAX_MODELS = 200;
const MODEL_ITEMS_BUDGET_BYTES = 48 * 1024;
const MAX_MODEL_ID_LENGTH = 1024;
const MAX_THINKING_LEVELS = 32;
const MAX_THINKING_LEVEL_LENGTH = 80;

const cloudModelListInputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  projectId: organizationIdSchema.optional(),
});

const cloudModelSchema = z.strictObject({
  modelId: z.string().min(1).max(MAX_MODEL_ID_LENGTH),
  label: z.string().max(160),
  provider: z.string().max(128).nullable(),
  family: z.string().max(128).nullable(),
  familyLabel: z.string().max(160).nullable(),
  contextWindow: z.number().int().positive().nullable(),
  thinkingLevels: z
    .array(z.string().max(MAX_THINKING_LEVEL_LENGTH))
    .max(MAX_THINKING_LEVELS),
  fastMode: z.boolean(),
  libraryEligibility: z.enum(['available', 'locked']),
});

const modelLibrarySchema = z.enum([
  'unlocked',
  'needs_sign_in',
  'needs_sign_in_then_purchase',
  'needs_purchase',
]);

const cloudModelListOutputSchema = z.strictObject({
  items: z.array(cloudModelSchema).max(MAX_MODELS),
  modelLibrary: modelLibrarySchema,
  defaultModelId: z.string().max(MAX_MODEL_ID_LENGTH).nullable(),
  defaultModelBlocked: z.boolean(),
  defaultModelUnavailable: z.boolean(),
  defaultModelFallbackId: z.string().max(MAX_MODEL_ID_LENGTH).nullable(),
  source: z.literal('live'),
  observationKind: z.literal('authority'),
  observedAt: z.iso.datetime(),
  repliedAt: z.null(),
});

export type CloudModelListInput = z.infer<typeof cloudModelListInputSchema>;
export type CloudModelListOutput = z.infer<typeof cloudModelListOutputSchema>;

async function loadBrowserFeatureIdentity(
  context: ServerAuthorizedToolContext,
): Promise<BrowserFeatureFlagUser | null> {
  const user = await (context.db ?? prisma).user.findUnique({
    where: { id: context.user.id },
    select: { externalId: true, email: true, name: true, role: true },
  });
  if (user === null || user.externalId !== context.user.externalId) return null;
  return {
    externalId: user.externalId,
    email: user.email,
    name: user.name,
    role: user.role,
  };
}

function boundedModelId(value: string | null | undefined): string | null {
  return value !== undefined &&
    value !== null &&
    value.length > 0 &&
    value.length <= MAX_MODEL_ID_LENGTH &&
    Buffer.byteLength(value, 'utf8') <= MAX_MODEL_ID_LENGTH
    ? value
    : null;
}

function projectCloudModelList(
  catalog: Awaited<ReturnType<typeof loadCloudModelCatalogForUser>>,
  observedAt: Date,
): CloudModelListOutput {
  const items: CloudModelListOutput['items'] = [];
  let remainingBytes = MODEL_ITEMS_BUDGET_BYTES;
  for (const model of catalog.models.slice(0, MAX_MODELS)) {
    const modelId = boundedModelId(model.id);
    if (modelId === null) continue;
    const item: CloudModelListOutput['items'][number] = {
      modelId,
      label: cloudSafeName(model.label, 'Unnamed model', 160),
      provider:
        model.provider === null ? null : cloudSafeName(model.provider, '', 128),
      family:
        model.family === null ? null : cloudSafeName(model.family, '', 128),
      familyLabel:
        model.familyLabel === null
          ? null
          : cloudSafeName(model.familyLabel, '', 160),
      contextWindow:
        typeof model.contextWindow === 'number' &&
        Number.isSafeInteger(model.contextWindow) &&
        model.contextWindow > 0
          ? model.contextWindow
          : null,
      thinkingLevels: (model.thinkingLevels ?? [])
        .slice(0, MAX_THINKING_LEVELS)
        .map((level) => cloudSafeName(level, '', MAX_THINKING_LEVEL_LENGTH)),
      fastMode: model.fastModeSupported === true,
      libraryEligibility: model.libraryEligibility ?? 'locked',
    };
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1;
    if (itemBytes > remainingBytes) break;
    remainingBytes -= itemBytes;
    items.push(item);
  }
  return {
    items,
    modelLibrary: catalog.modelLibrary ?? 'unlocked',
    defaultModelId: boundedModelId(catalog.defaultModelId),
    defaultModelBlocked: catalog.defaultModelBlocked,
    defaultModelUnavailable: catalog.defaultModelUnavailable === true,
    defaultModelFallbackId: boundedModelId(catalog.defaultModelFallbackId),
    ...authorityReadMetadata(observedAt),
  };
}

function safeReadFailure(error: unknown, project: boolean): ToolError {
  if (
    error instanceof CloudOwnerOrganizationNotFoundError ||
    error instanceof WorkOwnerRefusedError
  ) {
    return toolError(
      'not_found',
      project
        ? 'This project was not found.'
        : 'This organization was not found.',
    );
  }
  try {
    return mapCloudReadError(error, {
      notFound: project
        ? 'This project was not found.'
        : 'This organization was not found.',
      unavailable: 'The model catalog is unavailable.',
    });
  } catch {
    return toolError('unavailable', 'The model catalog is unavailable.');
  }
}

/** Shared managed model-listing behavior for the legacy and unified tools. */
export async function runCloudModelList(
  input: CloudModelListInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<CloudModelListOutput>> {
  const isProjectRead = input.projectId !== undefined;
  try {
    let verifiedOwner: VerifiedWorkOwner | undefined;
    // The AI gateway follows the verified owner, Personal included; the model
    // policy owner stays unset for Personal, as before (CAN-5811).
    let workOwner: VerifiedWorkOwner | undefined;
    if (input.projectId !== undefined) {
      const project = await resolveCloudProject(context, {
        organizationId: input.organizationId,
        projectId: input.projectId,
      });
      if (!project.ok) return project;
      await assertCloudWorkOwner(
        context.user.id,
        project.workspace.ownerOrganization,
      );
      verifiedOwner = verifiedWorkOwnerForWorkspace(
        project.workspace.ownerOrganization,
      );
    } else {
      const resolved = await resolveCloudOrganization(
        context,
        input.organizationId,
      );
      if (!resolved.ok) return resolved;
      if (!resolved.organization.personal) {
        const ownerId = await resolveCloudWorkspaceOwnerOrganization(
          context.user.id,
          resolved.organization.externalId,
        );
        verifiedOwner = {
          kind: 'organization',
          id: ownerId,
          externalId: resolved.organization.externalId.toLowerCase(),
        };
      } else {
        workOwner = { kind: 'personal' };
      }
    }

    const featureIdentity = await loadBrowserFeatureIdentity(context);
    if (featureIdentity === null) {
      return {
        ok: false,
        error: toolError('unavailable', 'The model catalog is unavailable.'),
      };
    }
    const policyOwner =
      verifiedOwner === undefined
        ? undefined
        : await resolvePolicyOwner(featureIdentity, verifiedOwner);
    const modelLibraryAccess = createModelLibraryAccessResolver(
      // Cloud MCP connections are signed-in account connections, not guest sessions.
      { id: context.user.id, isGuest: false },
      () => isModelLibraryRequiresPurchaseForBrowserUser(featureIdentity),
    );
    const modelLibrary = await modelLibraryAccess(
      verifiedOwner ?? { kind: 'personal' },
    );
    const catalog = await loadCloudModelCatalogForUser(context.user.id, {
      guestDisplayDefault: modelLibrary !== 'unlocked',
      modelLibrary,
      ...(verifiedOwner === undefined ? {} : { owner: policyOwner }),
      workOwner: verifiedOwner ?? workOwner,
    });
    const output = projectCloudModelList(catalog, new Date());
    return {
      ok: true,
      output,
      text: `Loaded ${output.items.length} available models.`,
    };
  } catch (error) {
    return {
      ok: false,
      error: safeReadFailure(error, isProjectRead),
    };
  }
}

export { cloudModelListInputSchema, cloudModelListOutputSchema };
