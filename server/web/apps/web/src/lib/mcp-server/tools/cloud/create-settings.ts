import { z } from 'zod';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import { verifiedWorkOwnerForWorkspace } from '@/lib/work-owner/verified-work-owner';
import { prisma } from '@/lib/prisma';
import { loadCloudModelCatalogForUser } from '@/lib/cloud/model-catalog';
import { resolveManagedChatPluginSelections } from './cloud-plugin-selections';
import {
  commitManagedChatCapabilities,
  prepareManagedChatCapabilities,
  readManagedChatFields,
  resolveManagedChatModelFacts,
  setManagedChatModelSelection,
} from '@/lib/cloud/managed-setters';
import type { HostTaskChatCreateInput } from '../../host-wire/task-chat';
import type { ServerAuthorizedToolContext } from '../../types';
import { toolError } from '../../tool-errors';
import type { ResolvedCloudTaskData } from './task-identities';
import { managedChatModelProviderError } from './chat-settings';
import {
  readReceiptedFieldProgress,
  writeReceiptedFieldProgress,
  runReceiptedFieldStep,
} from './receipted-field-steps';

const selectionsSchema = z.strictObject({
  collectionIds: z.array(z.string()),
  skillRefs: z.array(
    z.strictObject({ sourceId: z.string(), skillName: z.string() }),
  ),
  pluginRefs: z.array(
    z.strictObject({ marketplaceId: z.string(), pluginName: z.string() }),
  ),
  mcpServerRefs: z
    .array(z.strictObject({ serverId: z.string(), configId: z.string() }))
    .optional(),
});
const preparedSchema = z.strictObject({
  preparedVersion: z.literal(1),
  bundleDigest: z.string(),
  observations: z.strictObject({
    selectionObservation: z.strictObject({ token: z.string() }),
    targetToken: z.string(),
    requestedSelectionDigest: z.string(),
  }),
  proposedPruning: z.strictObject({
    sourceBundleDigests: z.array(z.string()),
    goneRefsDigest: z.string(),
    defaultRefsDigest: z.string(),
  }),
});
export const managedCreateSettingsStateSchema = z.strictObject({
  selections: selectionsSchema.optional(),
  observed: z
    .strictObject({
      modelDefinitionId: z.string().nullable(),
      modelSelectionMode: z.enum(['MANUAL', 'AUTO']),
      pluginSelectionObservation: z
        .strictObject({ token: z.string() })
        .nullable(),
    })
    .optional(),
  prepared: z
    .union([
      preparedSchema,
      z.strictObject({ status: z.literal('not_found') }),
      z.strictObject({
        status: z.literal('unavailable'),
        reason: z.literal('catalog_brand_unknown').optional(),
      }),
    ])
    .optional(),
  fields: z.strictObject({
    model: z.enum(['applied', 'failed']).optional(),
    plugins: z.enum(['applied', 'failed']).optional(),
  }),
});
const createProgressSchema = z.strictObject({
  operation: z.literal('task_chat_create'),
  projectId: z.string(),
  taskId: z.string(),
  chatId: z.string(),
  settingsState: managedCreateSettingsStateSchema.optional(),
});
type SettingsState = z.infer<typeof managedCreateSettingsStateSchema>;

function unsupported() {
  return toolError(
    'capability_missing',
    'The requested settings are not available for this chat.',
  );
}

/**
 * A ready chat of the task to read account and catalog facts through. A
 * worktree's root chat can be archived while the task stays active.
 */
async function liveChatExternalId(
  context: ServerAuthorizedToolContext,
  target: ResolvedCloudTaskData,
): Promise<string | null> {
  if (target.task.kind !== 'worktree') {
    return target.task.row.ownerChat.externalId;
  }
  const chat = await (context.db ?? prisma).cloudChat.findFirst({
    where: {
      cloudWorktreeId: target.task.row.id,
      archivedAt: null,
      purgedAt: null,
      provisioningState: 'READY',
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { externalId: true },
  });
  return chat?.externalId ?? null;
}

/** Validate catalog-dependent settings before claiming a new creation request. */
export async function preflightCreateSettings(
  input: HostTaskChatCreateInput,
  context: ServerAuthorizedToolContext,
  target: ResolvedCloudTaskData,
) {
  let provider: string | null | undefined;
  if (input.settings?.model !== undefined || input.settings?.auto === true) {
    try {
      const owner = verifiedWorkOwnerForWorkspace(
        target.workspace.ownerOrganization,
      );
      const catalog = await loadCloudModelCatalogForUser(context.user.id, {
        owner,
        workOwner: owner,
        ...(input.settings.model === undefined
          ? {}
          : { modelDefinitionId: input.settings.model }),
      });
      if (input.settings.auto === true) {
        const chatId = await liveChatExternalId(context, target);
        if (chatId === null)
          return { ok: false as const, error: unsupported() };
        const facts = await resolveManagedChatModelFacts(context.user.id, {
          chatExternalId: chatId,
        });
        if (!facts.modelLibraryUnlocked || !facts.autoRoutingAvailable) {
          return { ok: false as const, error: unsupported() };
        }
      }
      if (input.settings.model !== undefined) {
        const model = catalog.models.find(
          (item) => item.id === input.settings?.model,
        );
        provider = model?.provider;
        const refusal = managedChatModelProviderError(input.settings, provider);
        if (refusal !== null) return { ok: false as const, error: refusal };
        if (
          model === undefined ||
          (catalog.modelLibrary !== 'unlocked' &&
            model.libraryEligibility !== 'available')
        ) {
          return { ok: false as const, error: unsupported() };
        }
      }
    } catch {
      return { ok: false as const, error: unsupported() };
    }
  }
  let selections: RemoteControlChatTabPluginSelections | undefined;
  if (input.settings?.plugins !== undefined) {
    const chatId = await liveChatExternalId(context, target);
    if (chatId === null) return { ok: false as const, error: unsupported() };
    const selected = await resolveManagedChatPluginSelections(context, {
      taskId: input.taskId,
      chatId,
      itemIds: input.settings.plugins,
      modelDefinitionId: input.settings.model,
    });
    if (!selected.ok)
      return selected.error.code === 'invalid_argument'
        ? selected
        : { ok: false as const, error: unsupported() };
    selections = selected.selections;
  }
  const state: SettingsState = {
    ...(selections === undefined ? {} : { selections }),
    fields: {},
  };
  return { ok: true as const, state };
}

/** Creation owns the claim; settings share its progress and precede the opening turn. */
export async function applyCreateSettings(
  input: HostTaskChatCreateInput,
  context: ServerAuthorizedToolContext,
  receipt: { toolName: string; operationKey: string; claimToken: string },
  chatId: string,
) {
  if (
    input.settings?.model === undefined &&
    input.settings?.auto !== true &&
    input.settings?.plugins === undefined
  )
    return null;
  const raw = await readReceiptedFieldProgress(context, receipt);
  let progress = createProgressSchema.parse(raw);
  let state = progress.settingsState;
  if (state === undefined) return unsupported();
  if (state.observed === undefined) {
    const observed = await readManagedChatFields(context.db ?? prisma, {
      userId: context.user.id,
      chatExternalId: chatId,
    });
    if (observed === null) return unsupported();
    state = {
      ...state,
      observed: {
        modelDefinitionId: observed.modelDefinitionId,
        modelSelectionMode: observed.modelSelectionMode,
        pluginSelectionObservation: observed.pluginSelectionObservation,
      },
    };
    progress = { ...progress, settingsState: state };
    await writeReceiptedFieldProgress(context, { ...receipt, progress });
  }
  const observed = state.observed;
  if (observed === undefined) return unsupported();
  for (const field of ['model', 'plugins'] as const) {
    if (
      (field === 'model'
        ? input.settings?.model === undefined && input.settings?.auto !== true
        : input.settings?.plugins === undefined) ||
      state.fields[field] !== undefined
    )
      continue;
    const stepState: SettingsState = state;
    let facts: Awaited<ReturnType<typeof resolveManagedChatModelFacts>> | null =
      null;
    if (field === 'model') {
      try {
        facts = await resolveManagedChatModelFacts(context.user.id, {
          chatExternalId: chatId,
          ...(input.settings?.auto === true
            ? {}
            : {
                modelDefinitionId:
                  input.settings?.model ?? observed.modelDefinitionId,
              }),
        });
      } catch {
        facts = null;
      }
    }
    const selections = state.selections;
    progress = await runReceiptedFieldStep(context, {
      ...receipt,
      progress,
      field,
      ...(field === 'plugins'
        ? {
            prepare: async () =>
              selections === undefined
                ? { status: 'unavailable' }
                : prepareManagedChatCapabilities({
                    userId: context.user.id,
                    chatExternalId: chatId,
                    selections,
                  }),
            readPrepared: (value: typeof progress) =>
              value.settingsState?.prepared,
            withPrepared: (
              value: typeof progress,
              _field: string,
              prepared: unknown,
            ) => ({
              ...value,
              settingsState: managedCreateSettingsStateSchema.parse({
                ...stepState,
                prepared,
              }),
            }),
          }
        : {}),
      commit: async (tx, prepared) => {
        if (field === 'model') {
          if (facts === null) return 'failed';
          const result = await setManagedChatModelSelection(tx, {
            user: context.user.id,
            chatExternalId: chatId,
            target:
              input.settings?.auto === true
                ? { kind: 'auto' }
                : {
                    kind: 'manual',
                    modelDefinitionId: input.settings?.model ?? null,
                  },
            expected: observed,
            resolved: facts,
          });
          return result.status === 'applied' ? 'applied' : 'failed';
        }
        const parsed = preparedSchema.safeParse(prepared);
        if (!parsed.success) return 'failed';
        const result = await commitManagedChatCapabilities(tx, {
          userId: context.user.id,
          chatExternalId: chatId,
          prepared: parsed.data,
          expected: observed.pluginSelectionObservation,
        });
        return result.status === 'applied' ? 'applied' : 'failed';
      },
      withOutcome: (value, name, outcome) => ({
        ...value,
        settingsState: {
          ...value.settingsState,
          fields: { ...value.settingsState?.fields, [name]: outcome },
        },
      }),
    });
    state = progress.settingsState;
    if (state === undefined) return unsupported();
  }
  return Object.values(state.fields).includes('failed') ? unsupported() : null;
}
