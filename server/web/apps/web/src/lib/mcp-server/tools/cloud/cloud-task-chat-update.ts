import { z } from 'zod';
import {
  readManagedChatFields,
  resolveManagedChatModelFacts,
  setManagedChatModelSelection,
  setManagedChatThinkingLevel,
  setManagedChatFastMode,
  prepareManagedChatCapabilities,
  commitManagedChatCapabilities,
  type ManagedChatModelFacts,
} from '@/lib/cloud/managed-setters';
import {
  claimCloudWriteReceipt,
  cloudWriteArgumentsHash,
  completeCloudWriteReceipt,
  abandonCloudWriteReceipt,
} from '../../cloud-write-receipts';
import type { ManagedHostRoute } from '../../host-tool';
import {
  hostChatSummarySchema,
  hostTaskChatUpdateResultSchemaForInput,
  type HostTaskChatUpdateInput,
  type HostTaskChatUpdateResult,
} from '../../host-wire/task-chat';
import {
  toolError,
  toolSuccessResult,
  type ToolError,
} from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { prisma } from '@/lib/prisma';
import { loadCloudModelCatalogForUser } from '@/lib/cloud/model-catalog';
import { resolveCloudTaskChat } from './task-identities';
import { readManagedChat } from './task-read';
import { managedWriteReceipt } from './write-receipt';
import {
  authorizeManagedWriteProject,
  readManagedWriteReceipt,
} from './lifecycle-write';
import { runCloudModelList } from './cloud-model-list';
import { managedChatModelProviderError } from './chat-settings';
import { resolveManagedChatPluginSelections } from './cloud-plugin-selections';
import {
  readReceiptedFieldProgress,
  writeReceiptedFieldProgress,
  runReceiptedFieldStep,
  type ReceiptedFieldOutcome,
} from './receipted-field-steps';
import { releaseRemoteWriteClaim } from '../remote/remote-write';

const OPERATION = 'task_chat_update';
const SUCCESS_TEXT = 'Updated chat settings.';
const settingFieldSchema = z.enum([
  'model',
  'auto',
  'providerType',
  'thinkingLevel',
  'speed',
  'planMode',
  'plugins',
]);
const selectionSchema = z.object({
  modelDefinitionId: z.string().nullable(),
  modelSelectionMode: z.enum(['MANUAL', 'AUTO']),
  thinkingLevel: z.string().nullable(),
  fastMode: z.boolean().nullable(),
});
const preparedSchema = z.object({
  preparedVersion: z.literal(1),
  bundleDigest: z.string(),
  observations: z.object({
    selectionObservation: z.object({ token: z.string() }),
    targetToken: z.string(),
    requestedSelectionDigest: z.string(),
  }),
  proposedPruning: z.object({
    sourceBundleDigests: z.array(z.string()),
    goneRefsDigest: z.string(),
    defaultRefsDigest: z.string(),
  }),
});
const progressSchema = z.object({
  kind: z.literal('managed_task_chat_update_progress'),
  projectId: z.string(),
  organizationId: z.string().nullable(),
  observed: selectionSchema.extend({
    pluginSelectionObservation: z.object({ token: z.string() }).nullable(),
  }),
  chat: hostChatSummarySchema,
  fields: z.partialRecord(settingFieldSchema, z.enum(['applied', 'failed'])),
  selectionAfter: selectionSchema.optional(),
  prepared: z.unknown().optional(),
});
type Progress = z.infer<typeof progressSchema>;

function argumentsHash(input: HostTaskChatUpdateInput): string {
  return cloudWriteArgumentsHash({
    taskId: input.taskId,
    chatId: input.chatId,
    settings: input.settings,
  });
}

function unavailable() {
  return toolError('unavailable', 'The chat settings could not be updated.', {
    keyedMutation: true,
  });
}

function stored(input: HostTaskChatUpdateInput, value: unknown) {
  const parsed = hostTaskChatUpdateResultSchemaForInput(input).safeParse(value);
  return parsed.success ? parsed.data : null;
}

async function facts(
  context: ServerAuthorizedToolContext,
  chatExternalId: string,
  modelDefinitionId: string | null,
): Promise<ManagedChatModelFacts | null> {
  try {
    return await resolveManagedChatModelFacts(context.user.id, {
      chatExternalId,
      modelDefinitionId,
    });
  } catch {
    return null;
  }
}

async function requestedModelOption(
  input: HostTaskChatUpdateInput,
  context: ServerAuthorizedToolContext,
  progress: Progress,
): Promise<{ provider: string | null } | null> {
  if (input.settings.model === undefined) return null;
  try {
    if (progress.organizationId === null) {
      const personal = await loadCloudModelCatalogForUser(context.user.id, {
        workOwner: { kind: 'personal' },
      });
      return (
        personal.models.find((item) => item.id === input.settings.model) ?? null
      );
    }
    const catalog = await runCloudModelList(
      {
        projectId: progress.projectId,
        organizationId: progress.organizationId,
      },
      context,
    );
    return catalog.ok
      ? (catalog.output.items.find(
          (item) => item.modelId === input.settings.model,
        ) ?? null)
      : null;
  } catch {
    return null;
  }
}

async function run(
  input: HostTaskChatUpdateInput,
  context: ServerAuthorizedToolContext,
) {
  const claim = await claimCloudWriteReceipt(context, {
    toolName: OPERATION,
    operationKey: input.idempotencyKey,
    argumentsHash: argumentsHash(input),
  });
  if (claim.kind === 'replay') {
    const output = stored(input, claim.result);
    return output === null
      ? { ok: false as const, error: unavailable() }
      : { ok: true as const, output, text: SUCCESS_TEXT };
  }
  if (claim.kind === 'conflict')
    return {
      ok: false as const,
      error: toolError(
        'idempotency_conflict',
        'This idempotency key was used for a different chat operation.',
      ),
    };
  if (claim.kind === 'in_progress')
    return {
      ok: false as const,
      error: toolError(
        'host_in_progress',
        'The chat settings are still being updated. Retry with the same idempotency key.',
      ),
    };
  const receipt = {
    toolName: OPERATION,
    operationKey: input.idempotencyKey,
    claimToken: claim.claimToken,
  };
  try {
    const saved = await readReceiptedFieldProgress(context, receipt);
    let progress: Progress;
    if (saved === null) {
      const target = await resolveCloudTaskChat(context, input, {
        mode: 'write',
      });
      if (!target.ok) {
        await abandonCloudWriteReceipt(context, receipt);
        return target;
      }
      const observed = await readManagedChatFields(context.db ?? prisma, {
        userId: context.user.id,
        chatExternalId: input.chatId,
      });
      if (observed === null) {
        await abandonCloudWriteReceipt(context, receipt);
        return {
          ok: false as const,
          error: toolError('not_found', 'This chat was not found.'),
        };
      }
      const summary = await readManagedChat(context, target, input.chatId);
      progress = progressSchema.parse({
        kind: 'managed_task_chat_update_progress',
        projectId: target.workspace.externalId,
        organizationId: target.organization?.externalId ?? null,
        observed,
        chat: summary.chat,
        fields: {},
      });
      await writeReceiptedFieldProgress(context, { ...receipt, progress });
    } else {
      progress = progressSchema.parse(saved);
      const target = await resolveCloudTaskChat(context, input, {
        mode: 'write',
      });
      if (!target.ok) {
        await releaseRemoteWriteClaim(context, receipt);
        return { ok: false as const, error: target.error };
      }
      if (target.workspace.externalId !== progress.projectId) {
        await releaseRemoteWriteClaim(context, receipt);
        return {
          ok: false as const,
          error: toolError(
            'conflict',
            'The chat moved to another project after this update started.',
          ),
        };
      }
    }

    const modelOption =
      progress.fields.model === undefined
        ? await requestedModelOption(input, context, progress)
        : null;
    const modelSupported =
      modelOption !== null &&
      managedChatModelProviderError(input.settings, modelOption.provider) ===
        null;

    // Validate selection identities before any field can change. Only the
    // bounded prepared reference survives a retry; the catalog is never saved.
    if (
      input.settings.plugins !== undefined &&
      progress.fields.plugins === undefined &&
      progress.prepared === undefined
    ) {
      const selected = await resolveManagedChatPluginSelections(context, {
        taskId: input.taskId,
        chatId: input.chatId,
        itemIds: input.settings.plugins,
        ...(modelSupported ? { modelDefinitionId: input.settings.model } : {}),
      });
      if (
        !selected.ok &&
        (selected.error.code === 'invalid_argument' ||
          selected.error.code === 'failed_precondition') &&
        Object.keys(progress.fields).length === 0
      ) {
        await abandonCloudWriteReceipt(context, receipt);
        return selected;
      }
      const prepared = selected.ok
        ? await prepareManagedChatCapabilities({
            userId: context.user.id,
            chatExternalId: input.chatId,
            selections: selected.selections,
          })
        : { status: 'unavailable' };
      progress = { ...progress, prepared };
      await writeReceiptedFieldProgress(context, { ...receipt, progress });
    }

    for (const field of settingFieldSchema.options) {
      if (
        input.settings[field] === undefined ||
        progress.fields[field] !== undefined
      )
        continue;
      const current = progress.selectionAfter ?? progress.observed;
      let selectionAfter = progress.selectionAfter;
      let modelFacts: ManagedChatModelFacts | null = null;
      let supported = true;
      if (field === 'model') {
        const model = input.settings.model;
        if (model !== undefined) {
          supported = modelSupported;
          if (supported) modelFacts = await facts(context, input.chatId, model);
        }
      } else if (
        field === 'auto' ||
        field === 'thinkingLevel' ||
        field === 'speed'
      ) {
        modelFacts = await facts(
          context,
          input.chatId,
          current.modelDefinitionId,
        );
      }
      progress = await runReceiptedFieldStep(context, {
        ...receipt,
        progress,
        field,
        ...(field !== 'plugins'
          ? {}
          : {
              prepare: async () => {
                const selected = await resolveManagedChatPluginSelections(
                  context,
                  {
                    taskId: input.taskId,
                    chatId: input.chatId,
                    itemIds: input.settings.plugins ?? [],
                  },
                );
                if (!selected.ok) return { status: 'unavailable' };
                return prepareManagedChatCapabilities({
                  userId: context.user.id,
                  chatExternalId: input.chatId,
                  selections: selected.selections,
                });
              },
              readPrepared: (state: Progress) => state.prepared,
              withPrepared: (
                state: Progress,
                _field: string,
                prepared: unknown,
              ) => ({ ...state, prepared }),
            }),
        commit: async (tx, prepared) => {
          if (field === 'model' || field === 'auto') {
            if (!supported || modelFacts === null) return 'failed';
            const result = await setManagedChatModelSelection(tx, {
              user: context.user.id,
              chatExternalId: input.chatId,
              target:
                field === 'auto'
                  ? { kind: 'auto' }
                  : {
                      kind: 'manual',
                      modelDefinitionId: input.settings.model ?? null,
                    },
              expected: current,
              resolved: modelFacts,
            });
            if (result.status !== 'applied') return 'failed';
            selectionAfter = result.value;
            return 'applied';
          }
          if (field === 'thinkingLevel') {
            if (modelFacts === null) return 'failed';
            const result = await setManagedChatThinkingLevel(tx, {
              userId: context.user.id,
              chatExternalId: input.chatId,
              thinkingLevel: input.settings.thinkingLevel ?? null,
              expectedThinkingLevel: current.thinkingLevel,
              resolved: modelFacts,
            });
            return result.status === 'applied' ? 'applied' : 'failed';
          }
          if (field === 'speed') {
            if (input.settings.speed === 'ultrafast' || modelFacts === null)
              return 'failed';
            const result = await setManagedChatFastMode(tx, {
              userId: context.user.id,
              chatExternalId: input.chatId,
              fastMode: input.settings.speed === 'fast',
              expectedFastMode: current.fastMode,
              resolved: modelFacts,
            });
            return result.status === 'applied' ? 'applied' : 'failed';
          }
          if (field === 'plugins') {
            const parsed = preparedSchema.safeParse(prepared);
            if (!parsed.success) return 'failed';
            const result = await commitManagedChatCapabilities(tx, {
              userId: context.user.id,
              chatExternalId: input.chatId,
              prepared: parsed.data,
              expected: progress.observed.pluginSelectionObservation,
            });
            return result.status === 'applied' ? 'applied' : 'failed';
          }
          return 'failed';
        },
        withOutcome: (
          state: Progress,
          name: string,
          outcome: ReceiptedFieldOutcome,
        ): Progress => ({
          ...state,
          ...(selectionAfter === undefined ? {} : { selectionAfter }),
          fields: {
            ...state.fields,
            [name]: outcome,
            ...(field === 'model' && input.settings.providerType !== undefined
              ? { providerType: outcome }
              : {}),
          },
        }),
      });
    }
    let chat: HostTaskChatUpdateResult['chat'] = {
      ...progress.chat,
      source: 'cached',
    };
    try {
      const target = await resolveCloudTaskChat(context, input, {
        mode: 'write',
      });
      if (target.ok)
        chat = (await readManagedChat(context, target, input.chatId)).chat;
    } catch {
      /* Field outcomes remain authoritative if refresh is unavailable. */
    }
    const output = hostTaskChatUpdateResultSchemaForInput(input).parse({
      host: input.host,
      chat,
      fields: progress.fields,
      receipt: managedWriteReceipt(context, {
        operation: OPERATION,
        operationKey: input.idempotencyKey,
        projectId: progress.projectId,
        taskId: input.taskId,
        chatId: input.chatId,
      }),
    });
    const completed = await completeCloudWriteReceipt(context, {
      ...receipt,
      result: output,
    });
    const result = stored(input, completed);
    return result === null
      ? { ok: false as const, error: unavailable() }
      : { ok: true as const, output: result, text: SUCCESS_TEXT };
  } catch {
    await releaseRemoteWriteClaim(context, receipt).catch(() => undefined);
    return { ok: false as const, error: unavailable() };
  }
}

async function authorizeCollection(
  input: HostTaskChatUpdateInput,
  context: ServerAuthorizedToolContext,
): Promise<{ ok: true } | { ok: false; error: ToolError }> {
  try {
    const row = await readManagedWriteReceipt(context, {
      operation: OPERATION,
      operationKey: input.idempotencyKey,
    });
    if (row !== null) {
      if (row.argumentsHash !== argumentsHash(input))
        return {
          ok: false,
          error: toolError(
            'idempotency_conflict',
            'This idempotency key was used for a different chat operation.',
          ),
        };
      const completed = stored(input, row.resultJson);
      const pending = progressSchema.safeParse(row.resultJson);
      const projectId =
        completed?.receipt.projectId ??
        (pending.success ? pending.data.projectId : null);
      if (projectId !== null)
        return await authorizeManagedWriteProject(context, projectId);
    }
    const target = await resolveCloudTaskChat(context, input, {
      mode: 'write',
    });
    return target.ok ? { ok: true } : target;
  } catch {
    return { ok: false, error: unavailable() };
  }
}

export const managedTaskChatUpdateRoute: ManagedHostRoute<
  HostTaskChatUpdateInput,
  HostTaskChatUpdateResult
> = {
  managed: async (input, context) => {
    try {
      return await run(input, context);
    } catch {
      return { ok: false, error: unavailable() };
    }
  },
  managedAuthorizeCollection: authorizeCollection,
  managedPrepare: async (input, context) => {
    try {
      const row = await readManagedWriteReceipt(context, {
        operation: OPERATION,
        operationKey: input.idempotencyKey,
      });
      if (row !== null) {
        if (row.argumentsHash !== argumentsHash(input))
          return {
            ok: false,
            error: toolError(
              'idempotency_conflict',
              'This idempotency key was used for a different chat operation.',
            ),
          };
        if (
          row.status === 'COMPLETED' &&
          stored(input, row.resultJson) === null
        )
          return { ok: false, error: unavailable() };
        // A replay returns saved results, so it needs the project access a new call would.
        const authorized = await authorizeCollection(input, context);
        if (!authorized.ok) return authorized;
      } else {
        const target = await resolveCloudTaskChat(context, input, {
          mode: 'write',
        });
        if (!target.ok) return target;
      }
      return {
        ok: true,
        resolvedTargets: [
          { resourceKind: 'task', displayName: 'Task' },
          { resourceKind: 'chat', displayName: 'Chat' },
        ],
      };
    } catch {
      return { ok: false, error: unavailable() };
    }
  },
  managedReconcile: async (input, context) => {
    const row = await readManagedWriteReceipt(context, {
      operation: OPERATION,
      operationKey: input.idempotencyKey,
    });
    if (
      row === null ||
      row.status !== 'COMPLETED' ||
      row.argumentsHash !== argumentsHash(input)
    )
      return null;
    const output = stored(input, row.resultJson);
    return output === null ? null : toolSuccessResult(output, SUCCESS_TEXT);
  },
};
