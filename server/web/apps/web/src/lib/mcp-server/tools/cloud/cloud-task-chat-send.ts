import { z } from 'zod';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import { sendCloudConversationTurnForActor } from '@/lib/cloud/cloud-conversation-turn-for-actor';
import { CloudChatActorInputError } from '@/lib/cloud/cloud-chat-actor';
import { CloudBillingError } from '@/lib/cloud/cloud-billing';
import {
  CloudInvalidModelError,
  CloudNotFoundError,
} from '@/lib/cloud/cloud-service';
import type { CoreThinkingUpdate } from '@/lib/cloud/thinking';
import { isCoreThinkingLevel } from '@/lib/cloud/thinking';
import type {
  ManagedChatModelFacts,
  PreparedManagedChatCapabilities,
} from '@/lib/cloud/managed-setters';
import {
  commitManagedChatCapabilities,
  prepareManagedChatCapabilities,
  readManagedChatFields,
  resolveManagedChatModelFacts,
  setManagedChatModelSelection,
} from '@/lib/cloud/managed-setters';
import { prisma } from '@/lib/prisma';
import {
  verifiedWorkOwnerForWorkspace,
  WorkOwnerRefusedError,
} from '@/lib/work-owner/verified-work-owner';
import {
  hostTaskChatSendResultSchema,
  type HostTaskChatSendInput,
  type HostTaskChatSendResult,
} from '../../host-wire/task-chat';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ManagedHostRoute } from '../../host-tool';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
  type ToolError,
} from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  abandonCloudWriteReceipt,
  claimCloudWriteReceipt,
  cloudWriteArgumentsHash,
  completeCloudWriteReceipt,
  deterministicCloudWriteId,
  readCloudWriteReceiptProgress,
  writeCloudWriteReceiptProgress,
} from '../../cloud-write-receipts';
import { creditCeilingRefusal } from '../../limits/connection-limits';
import {
  authorizeManagedWriteProject,
  parseManagedWriteScope,
  type ManagedQueueCommandEnvelope,
  readManagedWriteReceipt,
} from './lifecycle-write';
import { releaseRemoteWriteClaim } from '../remote/remote-write';
import { managedWriteReceipt } from './write-receipt';
import { resolveCloudApiActor } from './cloud-actor';
import { derivedCloudId, mapCloudReadError } from './common';
import { managedTaskChatSettings } from './create-chat';
import { managedSteeringUnavailable } from './delivery';
import { resolveCloudTaskChat } from './task-identities';
import {
  managedChatModelProviderError,
  managedChatProviderModelInputError,
  managedPlanModeRefusal,
} from './chat-settings';
import {
  runReceiptedFieldStep,
  type ReceiptedFieldOutcome,
} from './receipted-field-steps';
import {
  activeConversationSourceKey,
  loadManagedConversationSnapshot,
  managedQueueCommandId,
  queuedTurnInSnapshot,
} from './queued-turn';
import { reconcileCloudTurnIntent } from './turn-intent';
import { resolveManagedChatPluginSelections } from './cloud-plugin-selections';
import {
  markCloudTurnProvenanceAccepted,
  moveCloudTurnProvenanceSession,
  recordCloudTurnProvenance,
} from './turn-provenance';
import { commandOwnedConversationTurn } from '@/lib/cloud/cloud-conversation-service';

const TOOL_NAME = 'task_chat_send';
const MESSAGE_NOT_FOUND = 'This task chat was not found.';
const MESSAGE_UNAVAILABLE = 'The message could not be delivered.';

type ResolvedChat = Extract<
  Awaited<ReturnType<typeof resolveCloudTaskChat>>,
  { ok: true }
>;

type TurnSettings = {
  readonly thinkingEffort?: CoreThinkingUpdate;
  readonly fastMode?: boolean;
};

const modelFactsSchema = z.strictObject({
  userId: z.number(),
  chatExternalId: z.string(),
  workspaceId: z.number(),
  ownerOrganizationId: z.number().nullable(),
  modelDefinitionId: z.string().nullable(),
  modelAvailable: z.boolean(),
  modelLibraryRequiresPurchase: z.boolean(),
  modelLibraryUnlocked: z.boolean(),
  autoRoutingAvailable: z.boolean(),
  guestAllowedCoreModel: z.boolean(),
  thinkingLevels: z.array(z.string()).optional(),
  fastModeSupported: z.boolean().optional(),
  resolvedAt: z.number(),
});
const managedPreparedSchema = z.strictObject({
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
const turnSettingsSchema = z.strictObject({
  thinkingEffort: z
    .custom<CoreThinkingUpdate>(
      (value) => value === null || isCoreThinkingLevel(value),
    )
    .optional(),
  fastMode: z.boolean().optional(),
});
const sendSettingsPlanSchema = z.strictObject({
  turn: turnSettingsSchema,
  modelSelectionMode: z.enum(['MANUAL', 'AUTO']).optional(),
  modelDefinitionId: z.string().optional(),
  modelFacts: modelFactsSchema.optional(),
  modelObservation: z
    .strictObject({
      modelDefinitionId: z.string().nullable(),
      modelSelectionMode: z.enum(['MANUAL', 'AUTO']),
    })
    .optional(),
  pluginObservation: z
    .strictObject({ token: z.string() })
    .nullable()
    .optional(),
  preparedPlugins: managedPreparedSchema.optional(),
  outcomes: z.strictObject({
    model: z.enum(['applied', 'failed']).optional(),
    auto: z.enum(['applied', 'failed']).optional(),
    plugins: z.enum(['applied', 'failed']).optional(),
  }),
});
const sendProgressSchema = z.strictObject({
  operation: z.literal(TOOL_NAME),
  projectId: z.string(),
  taskId: z.string(),
  chatId: z.string(),
  sendSettings: sendSettingsPlanSchema.optional(),
  queueCommand: z.unknown().optional(),
  queueEditHold: z.unknown().optional(),
  queueCommandPending: z.unknown().optional(),
});
type SendProgress = z.infer<typeof sendProgressSchema>;

/** Settings progress is private to this route; keep the shared scope strict. */
function parseSendWriteScope(value: unknown) {
  const parsed = sendProgressSchema.safeParse(value);
  if (!parsed.success) return null;
  const scope = Object.fromEntries(
    Object.entries(parsed.data).filter(([key]) => key !== 'sendSettings'),
  );
  return parseManagedWriteScope(scope, TOOL_NAME);
}

function unavailable(): ToolError {
  return toolError('unavailable', MESSAGE_UNAVAILABLE, {
    keyedMutation: true,
  });
}

function outcomeUnknown(): ToolError {
  return toolError(
    'host_outcome_unknown',
    'The message may have been accepted. Read the chat before retrying with the same key.',
  );
}

function sendError(error: unknown): ToolError {
  if (error instanceof CloudBillingError) {
    return toolError(
      'insufficient_credits',
      'There are not enough credits to send this message.',
    );
  }
  if (error instanceof WorkOwnerRefusedError) {
    return toolError(
      'organization_policy_denied',
      'The organization does not allow this message.',
    );
  }
  if (error instanceof CloudNotFoundError) {
    return toolError('not_found', MESSAGE_NOT_FOUND);
  }
  if (error instanceof CloudInvalidModelError) {
    return toolError(
      'capability_missing',
      'The selected model is no longer available.',
    );
  }
  if (error instanceof CloudChatActorInputError) {
    return error.status === 404
      ? toolError('not_found', MESSAGE_NOT_FOUND)
      : toolError(
          'failed_precondition',
          'The message cannot be sent with the current chat settings.',
        );
  }
  if (error instanceof CoreApiError) {
    if (error.code === 'AGENT_CONVERSATION_PROTOCOL_MISMATCH') {
      return toolError(
        'capability_missing',
        'This chat does not support message delivery.',
      );
    }
    if ([400, 401, 403, 404, 409, 422].includes(error.status)) {
      return toolError(
        'failed_precondition',
        'The message could not be accepted with the current chat settings.',
      );
    }
  }
  try {
    return mapCloudReadError(error, {
      notFound: MESSAGE_NOT_FOUND,
      unavailable: MESSAGE_UNAVAILABLE,
    });
  } catch {
    return unavailable();
  }
}

function canonicalArguments(input: HostTaskChatSendInput): string {
  return cloudWriteArgumentsHash({
    taskId: input.taskId,
    chatId: input.chatId,
    text: input.text,
    delivery: input.delivery,
    settings: input.settings ?? null,
  });
}

function turnSettings(input: HostTaskChatSendInput):
  | { readonly ok: true; readonly settings: TurnSettings }
  | {
      readonly ok: false;
      readonly error: ToolError;
    } {
  const planned = managedPlanModeRefusal(input.settings);
  if (planned !== null) return { ok: false, error: planned };
  if (input.settings?.providerType !== undefined) {
    const providerModelError = managedChatProviderModelInputError(
      input.settings,
    );
    if (providerModelError !== null) {
      return { ok: false, error: providerModelError };
    }
  }

  const mapped = managedTaskChatSettings(input.settings);
  if (!mapped.ok) return mapped;

  return {
    ok: true,
    settings: {
      ...(mapped.settings.thinkingLevel === undefined
        ? {}
        : { thinkingEffort: mapped.settings.thinkingLevel }),
      ...(mapped.settings.fastMode === undefined
        ? {}
        : { fastMode: mapped.settings.fastMode }),
    },
  };
}

async function resolveTarget(
  input: HostTaskChatSendInput,
  context: ServerAuthorizedToolContext,
  includeArchived = false,
): Promise<Awaited<ReturnType<typeof resolveCloudTaskChat>>> {
  try {
    return await resolveCloudTaskChat(context, input, {
      mode: 'write',
      ...(includeArchived ? { includeArchived: true } : {}),
    });
  } catch {
    return { ok: false, error: unavailable() };
  }
}

type SendPreflight =
  | {
      readonly ok: true;
      readonly target: ResolvedChat;
      readonly progress: SendProgress;
    }
  | { readonly ok: false; readonly error: ToolError };

async function preflightSendSettings(
  input: HostTaskChatSendInput,
  context: ServerAuthorizedToolContext,
  target: ResolvedChat,
): Promise<SendPreflight> {
  const settings = turnSettings(input);
  if (!settings.ok) return settings;

  let modelObservation:
    | {
        readonly modelDefinitionId: string | null;
        readonly modelSelectionMode: 'MANUAL' | 'AUTO';
      }
    | undefined;
  let pluginObservation: { readonly token: string } | null | undefined;
  let modelFacts: ManagedChatModelFacts | undefined;
  let preparedPlugins: PreparedManagedChatCapabilities | undefined;
  let modelProvider: string | null | undefined;
  const modelRequested =
    input.settings?.model !== undefined || input.settings?.auto === true;
  const pluginsRequested = input.settings?.plugins !== undefined;
  if (modelRequested || pluginsRequested) {
    try {
      const observed = await readManagedChatFields(context.db ?? prisma, {
        userId: context.user.id,
        chatExternalId: target.chat.chatId,
      });
      if (observed === null) {
        return {
          ok: false,
          error: toolError('not_found', MESSAGE_NOT_FOUND),
        };
      }
      if (modelRequested) {
        modelObservation = {
          modelDefinitionId: observed.modelDefinitionId,
          modelSelectionMode: observed.modelSelectionMode,
        };
      }
      if (pluginsRequested) {
        pluginObservation = observed.pluginSelectionObservation;
      }
    } catch {
      return { ok: false, error: unavailable() };
    }
  }

  const requestedModel = input.settings?.model;
  if (requestedModel !== undefined) {
    try {
      const [catalogService, managedSetters] = await Promise.all([
        import('@/lib/cloud/model-catalog'),
        import('@/lib/cloud/managed-setters'),
      ]);
      const owner = verifiedWorkOwnerForWorkspace(
        target.workspace.ownerOrganization,
      );
      const catalog = await catalogService.loadCloudModelCatalogForUser(
        context.user.id,
        { owner, workOwner: owner, modelDefinitionId: requestedModel },
      );
      const model = catalog.models.find(
        (candidate) => candidate.id === requestedModel,
      );
      modelProvider = model?.provider;
      const providerError = managedChatModelProviderError(
        input.settings,
        modelProvider,
      );
      if (providerError !== null) {
        return { ok: false, error: providerError };
      }
      if (
        model === undefined ||
        (catalog.modelLibrary !== 'unlocked' &&
          model.libraryEligibility !== 'available')
      ) {
        return {
          ok: false,
          error: toolError(
            'capability_missing',
            'The requested model is not available for this chat.',
          ),
        };
      }
      modelFacts = await managedSetters.resolveManagedChatModelFacts(
        context.user.id,
        {
          chatExternalId: target.chat.chatId,
          modelDefinitionId: requestedModel,
        },
      );
      if (!modelFacts.modelAvailable) {
        return {
          ok: false,
          error: toolError(
            'capability_missing',
            'The requested model is not available for this chat.',
          ),
        };
      }
    } catch {
      return {
        ok: false,
        error: toolError(
          'capability_missing',
          'The requested model or provider is not available.',
        ),
      };
    }
  } else if (input.settings?.auto === true) {
    try {
      modelFacts = await resolveManagedChatModelFacts(context.user.id, {
        chatExternalId: target.chat.chatId,
      });
    } catch {
      return {
        ok: false,
        error: toolError(
          'capability_missing',
          'Automatic model selection is not available for this chat.',
        ),
      };
    }
    if (!modelFacts.modelLibraryUnlocked || !modelFacts.autoRoutingAvailable) {
      return {
        ok: false,
        error: toolError(
          'capability_missing',
          'Automatic model selection is not available for this chat.',
        ),
      };
    }
  }

  if (input.settings?.plugins !== undefined) {
    const resolved = await resolveManagedChatPluginSelections(context, {
      taskId: input.taskId,
      chatId: input.chatId,
      itemIds: input.settings.plugins,
      ...(requestedModel === undefined
        ? {}
        : { modelDefinitionId: requestedModel }),
    });
    if (!resolved.ok) return { ok: false, error: resolved.error };
    try {
      const prepared = await prepareManagedChatCapabilities({
        userId: context.user.id,
        chatExternalId: input.chatId,
        selections: resolved.selections,
      });
      if ('status' in prepared) {
        return {
          ok: false,
          error:
            prepared.status === 'not_found'
              ? toolError('not_found', MESSAGE_NOT_FOUND)
              : toolError(
                  'capability_missing',
                  'The capability catalog is not available for this chat.',
                ),
        };
      }
      preparedPlugins = prepared;
    } catch {
      return { ok: false, error: unavailable() };
    }
  }

  const progress = sendProgressSchema.parse({
    operation: TOOL_NAME,
    projectId: target.workspace.externalId,
    taskId: input.taskId,
    chatId: input.chatId,
    sendSettings: {
      turn: settings.settings,
      outcomes: {},
      ...(input.settings?.auto === true
        ? { modelSelectionMode: 'AUTO' }
        : input.settings?.model === undefined
          ? {}
          : { modelSelectionMode: 'MANUAL' }),
      ...(requestedModel === undefined
        ? {}
        : { modelDefinitionId: requestedModel }),
      ...(modelFacts === undefined ? {} : { modelFacts }),
      ...(modelObservation === undefined ? {} : { modelObservation }),
      ...(input.settings?.plugins === undefined
        ? {}
        : {
            pluginObservation,
            preparedPlugins,
          }),
    },
  });
  return { ok: true, target, progress };
}

function withSendSettingOutcome(
  progress: SendProgress,
  field: 'model' | 'auto' | 'plugins',
  outcome: ReceiptedFieldOutcome,
): SendProgress {
  const sendSettings = progress.sendSettings;
  if (sendSettings === undefined) return progress;
  return {
    ...progress,
    sendSettings: {
      ...sendSettings,
      outcomes:
        field === 'model'
          ? { ...sendSettings.outcomes, model: outcome }
          : field === 'auto'
            ? { ...sendSettings.outcomes, auto: outcome }
            : { ...sendSettings.outcomes, plugins: outcome },
    },
  };
}

function withPreparedSendPlugins(
  progress: SendProgress,
  prepared: unknown,
): SendProgress {
  const sendSettings = progress.sendSettings;
  const parsed = managedPreparedSchema.safeParse(prepared);
  if (sendSettings === undefined || !parsed.success) return progress;
  return {
    ...progress,
    sendSettings: { ...sendSettings, preparedPlugins: parsed.data },
  };
}

function storedResult(
  result: unknown,
): ToolServiceOutcome<HostTaskChatSendResult> {
  const parsed = hostTaskChatSendResultSchema.safeParse(result);
  return parsed.success
    ? {
        ok: true,
        output: parsed.data,
        text: 'Sent a message to the task chat.',
      }
    : { ok: false, error: unavailable() };
}

type ReceiptInspection =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'pending';
      readonly scope: ReturnType<typeof parseManagedWriteScope>;
    }
  | {
      readonly kind: 'return';
      readonly outcome: ToolServiceOutcome<HostTaskChatSendResult>;
    };

async function inspectReceipt(
  input: HostTaskChatSendInput,
  context: ServerAuthorizedToolContext,
): Promise<ReceiptInspection> {
  let row: Awaited<ReturnType<typeof readManagedWriteReceipt>>;
  try {
    row = await readManagedWriteReceipt(context, {
      operation: TOOL_NAME,
      operationKey: input.idempotencyKey,
    });
  } catch {
    return { kind: 'return', outcome: { ok: false, error: unavailable() } };
  }
  if (row === null) return { kind: 'none' };
  if (row.status === 'PENDING') {
    if (row.argumentsHash !== canonicalArguments(input)) {
      return {
        kind: 'return',
        outcome: {
          ok: false,
          error: toolError(
            'idempotency_conflict',
            'This idempotency key was used for a different chat message.',
          ),
        },
      };
    }
    const scope = parseSendWriteScope(row.resultJson);
    if (
      scope === null ||
      scope.taskId !== input.taskId ||
      scope.chatId !== input.chatId
    ) {
      return { kind: 'pending', scope: null };
    }
    try {
      const authorized = await authorizeManagedWriteProject(
        context,
        scope.projectId,
      );
      return authorized.ok
        ? { kind: 'pending', scope }
        : { kind: 'return', outcome: authorized };
    } catch {
      return { kind: 'return', outcome: { ok: false, error: unavailable() } };
    }
  }
  const saved = storedResult(row.resultJson);
  if (!saved.ok) return { kind: 'return', outcome: saved };
  const projectId = saved.output.receipt.projectId;
  if (projectId === null) {
    return { kind: 'return', outcome: { ok: false, error: unavailable() } };
  }
  try {
    const authorized = await authorizeManagedWriteProject(context, projectId);
    if (!authorized.ok) return { kind: 'return', outcome: authorized };
  } catch {
    return { kind: 'return', outcome: { ok: false, error: unavailable() } };
  }
  return {
    kind: 'return',
    outcome:
      row.argumentsHash === canonicalArguments(input)
        ? saved
        : {
            ok: false,
            error: toolError(
              'idempotency_conflict',
              'This idempotency key was used for a different chat message.',
            ),
          },
  };
}

async function authorizePendingReceipt(
  input: HostTaskChatSendInput,
  context: ServerAuthorizedToolContext,
): Promise<
  { readonly ok: true } | { readonly ok: false; readonly error: ToolError }
> {
  try {
    const row = await readManagedWriteReceipt(context, {
      operation: TOOL_NAME,
      operationKey: input.idempotencyKey,
    });
    const scope =
      row?.status === 'PENDING' &&
      row.argumentsHash === canonicalArguments(input)
        ? parseSendWriteScope(row.resultJson)
        : null;
    if (
      scope !== null &&
      scope.taskId === input.taskId &&
      scope.chatId === input.chatId
    ) {
      return await authorizeManagedWriteProject(context, scope.projectId);
    }
    const target = await resolveTarget(input, context, true);
    return target.ok ? { ok: true } : target;
  } catch {
    return { ok: false, error: unavailable() };
  }
}

async function authorizeStoredResult(
  result: unknown,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<HostTaskChatSendResult>> {
  const saved = storedResult(result);
  if (!saved.ok) return saved;
  const projectId = saved.output.receipt.projectId;
  if (projectId === null) return { ok: false, error: unavailable() };
  try {
    const authorized = await authorizeManagedWriteProject(context, projectId);
    return authorized.ok ? saved : authorized;
  } catch {
    return { ok: false, error: unavailable() };
  }
}

function sendOutput(
  context: ServerAuthorizedToolContext,
  input: HostTaskChatSendInput,
  target: ResolvedChat,
  accepted: Awaited<ReturnType<typeof sendCloudConversationTurnForActor>>,
  delivery: HostTaskChatSendResult['delivery'],
  steerRefusal?: HostTaskChatSendResult['steerRefusal'],
): HostTaskChatSendResult {
  const messageId = derivedCloudId(
    'message',
    input.chatId,
    accepted.message.id,
  );
  const turnId = derivedCloudId('turn', input.chatId, accepted.turn.turnId);
  const queuedMessageId =
    delivery === 'queued' ? accepted.turn.turnId : undefined;
  return {
    host: 'linux-managed',
    taskId: input.taskId,
    chatId: input.chatId,
    delivery,
    messageId,
    ...(queuedMessageId === undefined ? {} : { queuedMessageId }),
    ...(steerRefusal === undefined ? {} : { steerRefusal }),
    receipt: managedWriteReceipt(context, {
      operation: TOOL_NAME,
      operationKey: input.idempotencyKey,
      projectId: target.workspace.externalId,
      taskId: input.taskId,
      chatId: input.chatId,
      messageId,
      turnId,
      queuedMessageId,
      status: 'accepted',
      delivery,
    }),
  };
}

async function deliveredOutput(
  context: ServerAuthorizedToolContext,
  input: HostTaskChatSendInput,
  originalTarget: ResolvedChat,
  accepted: Awaited<ReturnType<typeof sendCloudConversationTurnForActor>>,
  replay: {
    readonly claimToken: string;
    readonly resumedClaim: boolean;
    readonly command: ManagedQueueCommandEnvelope | null;
    readonly progress?: SendProgress;
  },
): Promise<HostTaskChatSendResult> {
  if (accepted.turn.status !== 'QUEUED') {
    return sendOutput(context, input, originalTarget, accepted, 'started');
  }

  if (input.delivery === 'queue') {
    return sendOutput(context, input, originalTarget, accepted, 'queued');
  }
  if (input.delivery === 'steer') {
    return sendOutput(
      context,
      input,
      originalTarget,
      accepted,
      'queued',
      managedSteeringUnavailable,
    );
  }

  if (replay.resumedClaim && replay.command !== null) {
    const command = replay.command;
    if (
      command.action !== 'promote' ||
      command.turnId !== accepted.turn.turnId ||
      command.userMessageId !== accepted.turn.userMessageId ||
      accepted.sessionId !== originalTarget.chat.coreAgentSessionId
    ) {
      throw new Error('The saved queue command is unavailable.');
    }
    try {
      await commandOwnedConversationTurn(
        originalTarget.chat,
        command.turnId,
        command.action,
        {
          commandId: command.commandId,
          expectedStateVersion: command.expectedStateVersion,
          ...(command.sourceKey === undefined
            ? {}
            : { interruptTurnId: command.sourceKey }),
        },
      );
      return sendOutput(
        context,
        input,
        originalTarget,
        accepted,
        'interrupting',
      );
    } catch (error) {
      if (
        error instanceof CoreApiError &&
        error.status >= 400 &&
        error.status < 500
      ) {
        return sendOutput(context, input, originalTarget, accepted, 'queued');
      }
      throw error;
    }
  }

  const latest = await resolveTarget(input, context);
  if (!latest.ok || latest.chat.coreAgentSessionId !== accepted.sessionId) {
    return sendOutput(context, input, originalTarget, accepted, 'queued');
  }

  let snapshot;
  try {
    snapshot = await loadManagedConversationSnapshot(latest.chat);
  } catch {
    return sendOutput(context, input, originalTarget, accepted, 'queued');
  }
  const queuedTurn = queuedTurnInSnapshot(snapshot, accepted.turn.turnId);
  if (queuedTurn === null) {
    const observed = snapshot.turns.find(
      (turn) => turn.turnId === accepted.turn.turnId,
    );
    const delivery = observed?.status === 'RUNNING' ? 'started' : 'queued';
    return sendOutput(context, input, originalTarget, accepted, delivery);
  }

  let sourceKey: string | null;
  try {
    sourceKey = await activeConversationSourceKey(latest.chat, snapshot);
  } catch {
    sourceKey = null;
  }
  if (sourceKey === null) {
    return sendOutput(context, input, originalTarget, accepted, 'queued');
  }

  const command: ManagedQueueCommandEnvelope = {
    action: 'promote',
    turnId: queuedTurn.turnId,
    userMessageId: queuedTurn.userMessageId,
    commandId: managedQueueCommandId(context, {
      toolName: TOOL_NAME,
      operationKey: input.idempotencyKey,
      action: 'promote',
      stateVersion: snapshot.stateVersion,
      sourceKey,
    }),
    expectedStateVersion: snapshot.stateVersion,
    sourceKey,
  };
  await writeCloudWriteReceiptProgress(context, {
    toolName: TOOL_NAME,
    operationKey: input.idempotencyKey,
    claimToken: replay.claimToken,
    progress: {
      ...(replay.progress ?? {}),
      operation: TOOL_NAME,
      projectId: originalTarget.workspace.externalId,
      taskId: input.taskId,
      chatId: input.chatId,
      queueCommand: command,
    },
  });

  try {
    await commandOwnedConversationTurn(
      latest.chat,
      command.turnId,
      command.action,
      {
        commandId: command.commandId,
        expectedStateVersion: command.expectedStateVersion,
        ...(command.sourceKey === undefined
          ? {}
          : { interruptTurnId: command.sourceKey }),
      },
    );
    return sendOutput(context, input, originalTarget, accepted, 'interrupting');
  } catch (error) {
    if (
      error instanceof CoreApiError &&
      error.status >= 400 &&
      error.status < 500
    ) {
      return sendOutput(context, input, originalTarget, accepted, 'queued');
    }
    throw error;
  }
}

async function run(
  input: HostTaskChatSendInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<HostTaskChatSendResult>> {
  const inspection = await inspectReceipt(input, context);
  if (inspection.kind === 'return') return inspection.outcome;
  if (inspection.kind === 'pending' && inspection.scope === null) {
    return { ok: false, error: unavailable() };
  }
  const planModeError = managedPlanModeRefusal(input.settings);
  if (planModeError !== null) return { ok: false, error: planModeError };
  if (input.settings?.providerType !== undefined) {
    const providerModelError = managedChatProviderModelInputError(
      input.settings,
    );
    if (providerModelError !== null) {
      return { ok: false, error: providerModelError };
    }
  }
  if (input.text.trim().length === 0) {
    return {
      ok: false,
      error: toolError('invalid_argument', 'A chat message cannot be blank.'),
    };
  }
  if (!context.openFeatureGates.has('cloud:agents')) {
    return {
      ok: false,
      error: toolError(
        'capability_missing',
        'The requested chat capability is not available.',
      ),
    };
  }

  let preflightTarget: ResolvedChat | undefined;
  let preflightProgress: SendProgress | undefined;
  if (inspection.kind === 'none' && input.settings !== undefined) {
    const target = await resolveTarget(input, context);
    if (!target.ok) return target;
    const preflight = await preflightSendSettings(input, context, target);
    if (!preflight.ok) return { ok: false, error: preflight.error };
    preflightTarget = preflight.target;
    preflightProgress = preflight.progress;
  }

  let claimToken: string | undefined;
  let resumedClaim = false;
  let effectOccurred = false;
  let resumedCommand: ManagedQueueCommandEnvelope | null = null;
  let resumedProgress: SendProgress | undefined;
  let operationProgress: SendProgress | undefined;
  try {
    const claim = await claimCloudWriteReceipt(context, {
      toolName: TOOL_NAME,
      operationKey: input.idempotencyKey,
      argumentsHash: canonicalArguments(input),
    });
    if (claim.kind === 'conflict') {
      return {
        ok: false,
        error: toolError(
          'idempotency_conflict',
          'This idempotency key was used for a different chat message.',
        ),
      };
    }
    if (claim.kind === 'replay') {
      return await authorizeStoredResult(claim.result, context);
    }
    if (claim.kind === 'in_progress') {
      const authorized =
        inspection.kind === 'pending' && inspection.scope !== null
          ? { ok: true as const }
          : await authorizePendingReceipt(input, context);
      if (!authorized.ok) return authorized;
      return {
        ok: false,
        error: toolError(
          'host_in_progress',
          'This message is still being processed. Retry with the same key.',
          { details: { task_id: input.taskId } },
        ),
      };
    }
    claimToken = claim.claimToken;
    resumedClaim = claim.kind === 'resume';
    effectOccurred = resumedClaim;

    if (resumedClaim) {
      let progress: unknown | null;
      try {
        progress = await readCloudWriteReceiptProgress(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        });
      } catch {
        await releaseRemoteWriteClaim(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        }).catch(() => undefined);
        return { ok: false, error: unavailable() };
      }
      const scope = parseSendWriteScope(progress);
      const parsedProgress = sendProgressSchema.safeParse(progress);
      if (!parsedProgress.success) {
        await releaseRemoteWriteClaim(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        }).catch(() => undefined);
        return { ok: false, error: unavailable() };
      }
      resumedProgress = parsedProgress.data;
      if (
        input.settings !== undefined &&
        resumedProgress.sendSettings === undefined
      ) {
        await releaseRemoteWriteClaim(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        }).catch(() => undefined);
        return { ok: false, error: outcomeUnknown() };
      }
      if (scope !== null) {
        if (scope.taskId !== input.taskId || scope.chatId !== input.chatId) {
          await releaseRemoteWriteClaim(context, {
            toolName: TOOL_NAME,
            operationKey: input.idempotencyKey,
            claimToken,
          }).catch(() => undefined);
          return { ok: false, error: unavailable() };
        }
        const authorized = await authorizeManagedWriteProject(
          context,
          scope.projectId,
        );
        if (!authorized.ok) {
          await releaseRemoteWriteClaim(context, {
            toolName: TOOL_NAME,
            operationKey: input.idempotencyKey,
            claimToken,
          }).catch(() => undefined);
          return authorized;
        }
        resumedCommand = scope.queueCommand ?? null;
      } else {
        await releaseRemoteWriteClaim(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        }).catch(() => undefined);
        return { ok: false, error: unavailable() };
      }
    }

    const targetResult =
      preflightTarget ?? (await resolveTarget(input, context, resumedClaim));
    if (!targetResult.ok) {
      if (resumedClaim) {
        await releaseRemoteWriteClaim(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        }).catch(() => undefined);
        return { ok: false, error: outcomeUnknown() };
      }
      await abandonCloudWriteReceipt(context, {
        toolName: TOOL_NAME,
        operationKey: input.idempotencyKey,
        claimToken,
      }).catch(() => undefined);
      return targetResult;
    }
    let resolved = targetResult;
    operationProgress = resumedProgress ?? preflightProgress;
    const settings =
      operationProgress?.sendSettings === undefined
        ? turnSettings(input)
        : { ok: true as const, settings: operationProgress.sendSettings.turn };
    if (!settings.ok) {
      if (resumedClaim) {
        await releaseRemoteWriteClaim(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        }).catch(() => undefined);
        return { ok: false, error: outcomeUnknown() };
      }
      await abandonCloudWriteReceipt(context, {
        toolName: TOOL_NAME,
        operationKey: input.idempotencyKey,
        claimToken,
      }).catch(() => undefined);
      return { ok: false, error: settings.error };
    }

    if (
      !resumedClaim &&
      operationProgress?.sendSettings !== undefined &&
      (operationProgress.sendSettings.modelObservation !== undefined ||
        operationProgress.sendSettings.pluginObservation !== undefined)
    ) {
      try {
        const observed = await readManagedChatFields(context.db ?? prisma, {
          userId: context.user.id,
          chatExternalId: input.chatId,
        });
        if (observed === null) {
          await abandonCloudWriteReceipt(context, {
            toolName: TOOL_NAME,
            operationKey: input.idempotencyKey,
            claimToken,
          }).catch(() => undefined);
          return {
            ok: false,
            error: toolError('not_found', MESSAGE_NOT_FOUND),
          };
        }
        const savedSettings = operationProgress.sendSettings;
        operationProgress = sendProgressSchema.parse({
          ...operationProgress,
          sendSettings: {
            ...savedSettings,
            ...(savedSettings.modelObservation === undefined
              ? {}
              : {
                  modelObservation: {
                    modelDefinitionId: observed.modelDefinitionId,
                    modelSelectionMode: observed.modelSelectionMode,
                  },
                }),
            ...(savedSettings.pluginObservation === undefined
              ? {}
              : { pluginObservation: observed.pluginSelectionObservation }),
          },
        });
      } catch {
        await abandonCloudWriteReceipt(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        }).catch(() => undefined);
        return { ok: false, error: unavailable() };
      }
    }

    const releaseResumedClaim = async () => {
      if (!resumedClaim || claimToken === undefined) return;
      await releaseRemoteWriteClaim(context, {
        toolName: TOOL_NAME,
        operationKey: input.idempotencyKey,
        claimToken,
      }).catch(() => undefined);
    };

    if (inspection.kind !== 'pending' || inspection.scope === null) {
      try {
        operationProgress ??= sendProgressSchema.parse({
          operation: TOOL_NAME,
          projectId: resolved.workspace.externalId,
          taskId: input.taskId,
          chatId: input.chatId,
        });
        await writeCloudWriteReceiptProgress(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
          progress: operationProgress,
        });
      } catch {
        if (resumedClaim) {
          await releaseRemoteWriteClaim(context, {
            toolName: TOOL_NAME,
            operationKey: input.idempotencyKey,
            claimToken,
          }).catch(() => undefined);
        } else {
          await abandonCloudWriteReceipt(context, {
            toolName: TOOL_NAME,
            operationKey: input.idempotencyKey,
            claimToken,
          }).catch(() => undefined);
        }
        return { ok: false, error: unavailable() };
      }
    }

    const ceilingRefusal = creditCeilingRefusal(context);
    if (ceilingRefusal !== null) {
      if (resumedClaim) {
        await releaseRemoteWriteClaim(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        }).catch(() => undefined);
      } else {
        await abandonCloudWriteReceipt(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        });
      }
      return { ok: false, error: ceilingRefusal };
    }

    const actorResult = await resolveCloudApiActor(context);
    if (!actorResult.ok) {
      if (resumedClaim) {
        await releaseRemoteWriteClaim(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        }).catch(() => undefined);
      } else {
        await abandonCloudWriteReceipt(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        });
      }
      return actorResult;
    }

    const stepClaimToken = claimToken;
    if (stepClaimToken === undefined) {
      return { ok: false, error: unavailable() };
    }
    const releaseForSettings = async () =>
      releaseRemoteWriteClaim(context, {
        toolName: TOOL_NAME,
        operationKey: input.idempotencyKey,
        claimToken: stepClaimToken,
      }).catch(() => undefined);
    const sendSettingsPlan = operationProgress?.sendSettings;
    const requestedModelId = input.settings?.model;
    const modelStepField = input.settings?.auto === true ? 'auto' : 'model';
    if (requestedModelId !== undefined || input.settings?.auto === true) {
      const modelFacts = sendSettingsPlan?.modelFacts;
      const modelObservation = sendSettingsPlan?.modelObservation;
      const modelSelectionMode = sendSettingsPlan?.modelSelectionMode;
      if (
        operationProgress === undefined ||
        modelFacts === undefined ||
        modelObservation === undefined ||
        modelSelectionMode === undefined
      ) {
        await releaseForSettings();
        return { ok: false, error: outcomeUnknown() };
      }
      const currentProgress = operationProgress;
      if (sendSettingsPlan?.outcomes[modelStepField] === undefined) {
        operationProgress = await runReceiptedFieldStep(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken: stepClaimToken,
          progress: currentProgress,
          field: modelStepField,
          commit: async (tx) => {
            const result = await setManagedChatModelSelection(tx, {
              user: context.user.id,
              chatExternalId: input.chatId,
              target:
                modelSelectionMode === 'AUTO'
                  ? { kind: 'auto' }
                  : {
                      kind: 'manual',
                      modelDefinitionId: requestedModelId ?? null,
                    },
              expected: modelObservation,
              resolved: modelFacts,
            });
            return result.status === 'applied' ? 'applied' : 'failed';
          },
          withOutcome: (progress, _field, outcome) =>
            withSendSettingOutcome(progress, modelStepField, outcome),
        });
        effectOccurred = true;
      }
      if (
        operationProgress.sendSettings?.outcomes[modelStepField] !== 'applied'
      ) {
        await releaseForSettings();
        return {
          ok: false,
          error: toolError(
            'failed_precondition',
            'The requested model setting could not be applied before sending.',
          ),
        };
      }
    }

    if (input.settings?.plugins !== undefined) {
      if (operationProgress === undefined) {
        await releaseForSettings();
        return { ok: false, error: outcomeUnknown() };
      }
      const pluginPlan = operationProgress.sendSettings;
      if (
        pluginPlan === undefined ||
        pluginPlan.pluginObservation === undefined ||
        pluginPlan.preparedPlugins === undefined
      ) {
        await releaseForSettings();
        return { ok: false, error: outcomeUnknown() };
      }
      const currentProgress = operationProgress;
      const pluginObservation = pluginPlan.pluginObservation;
      if (pluginPlan.outcomes.plugins === undefined) {
        const preparedPlugins = pluginPlan.preparedPlugins;
        operationProgress = await runReceiptedFieldStep(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken: stepClaimToken,
          progress: currentProgress,
          field: 'plugins',
          prepare: async () => preparedPlugins,
          readPrepared: (progress) => progress.sendSettings?.preparedPlugins,
          withPrepared: (progress, _field, prepared) =>
            withPreparedSendPlugins(progress, prepared),
          commit: async (tx, prepared) => {
            const parsed = managedPreparedSchema.safeParse(prepared);
            if (!parsed.success) return 'failed';
            const result = await commitManagedChatCapabilities(tx, {
              userId: context.user.id,
              chatExternalId: input.chatId,
              prepared: parsed.data,
              expected: pluginObservation,
            });
            return result.status === 'applied' ? 'applied' : 'failed';
          },
          withOutcome: (progress, _field, outcome) =>
            withSendSettingOutcome(progress, 'plugins', outcome),
        });
        effectOccurred = true;
      }
      if (operationProgress.sendSettings?.outcomes.plugins !== 'applied') {
        await releaseForSettings();
        return {
          ok: false,
          error: toolError(
            'failed_precondition',
            'The requested plugins could not be applied before sending.',
          ),
        };
      }
    }

    if (
      input.settings?.model !== undefined ||
      input.settings?.auto === true ||
      input.settings?.plugins !== undefined
    ) {
      // Refresh committed settings and re-check write access before posting.
      const refreshed = await resolveTarget(input, context, resumedClaim);
      if (!refreshed.ok) {
        await releaseForSettings();
        return { ok: false, error: outcomeUnknown() };
      }
      resolved = refreshed;
    }

    let priorTurn: Awaited<
      ReturnType<typeof sendCloudConversationTurnForActor>
    > | null = null;
    let agentSender;
    try {
      const provenance = await recordCloudTurnProvenance(context, {
        chatExternalId: resolved.chat.chatId,
        clientRequestId: deterministicCloudWriteId(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          purpose: 'request',
        }),
        kind: 'FOLLOW_UP',
        coreSessionId: resolved.chat.coreAgentSessionId,
      });
      agentSender = provenance.sender;
      const standing = await reconcileCloudTurnIntent(context, {
        chat: resolved.chat,
        clientRequestId: deterministicCloudWriteId(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          purpose: 'request',
        }),
        recordedSessionId: provenance.coreSessionId,
      });
      if (standing.kind === 'unknown') {
        await releaseResumedClaim();
        return { ok: false, error: outcomeUnknown() };
      }
      if (standing.kind === 'accepted') priorTurn = standing.receipt;
    } catch {
      await releaseResumedClaim();
      return { ok: false, error: outcomeUnknown() };
    }

    let accepted = priorTurn;
    if (accepted === null) {
      try {
        const thinkingEffort =
          settings.settings.thinkingEffort === undefined
            ? isCoreThinkingLevel(resolved.chat.thinkingLevel)
              ? resolved.chat.thinkingLevel
              : undefined
            : settings.settings.thinkingEffort;
        const fastMode =
          settings.settings.fastMode === undefined
            ? (resolved.chat.fastMode ?? undefined)
            : settings.settings.fastMode;
        accepted = await sendCloudConversationTurnForActor(
          actorResult.actor,
          {
            access: {
              chat: resolved.chat,
              actor: {
                userId: context.user.id,
                isOwner: true,
                capabilities: ['VIEW', 'PROMPT'],
              },
            },
            clientRequestId: deterministicCloudWriteId(context, {
              toolName: TOOL_NAME,
              operationKey: input.idempotencyKey,
              purpose: 'request',
            }),
            content: input.text,
            agentSender,
            ...(thinkingEffort === undefined ? {} : { thinkingEffort }),
            ...(fastMode === undefined ? {} : { fastMode }),
            retryUncertain: true,
            expectedCoreSessionId: resolved.chat.coreAgentSessionId,
            onSessionContinued: (move) =>
              moveCloudTurnProvenanceSession(context, {
                chatExternalId: resolved.chat.chatId,
                clientRequestId: deterministicCloudWriteId(context, {
                  toolName: TOOL_NAME,
                  operationKey: input.idempotencyKey,
                  purpose: 'request',
                }),
                ...move,
              }),
          },
          {
            onEffect: () => {
              effectOccurred = true;
            },
          },
        );
      } catch (error) {
        if (!effectOccurred) {
          await abandonCloudWriteReceipt(context, {
            toolName: TOOL_NAME,
            operationKey: input.idempotencyKey,
            claimToken,
          }).catch(() => undefined);
          return { ok: false, error: sendError(error) };
        }
        await releaseResumedClaim();
        return { ok: false, error: outcomeUnknown() };
      }
    }
    effectOccurred = true;

    const clientRequestId = deterministicCloudWriteId(context, {
      toolName: TOOL_NAME,
      operationKey: input.idempotencyKey,
      purpose: 'request',
    });
    await markCloudTurnProvenanceAccepted(context, {
      chatExternalId: resolved.chat.chatId,
      clientRequestId,
      coreTurnId: accepted.turn.turnId,
    }).catch(() => undefined);

    let output: HostTaskChatSendResult;
    try {
      output = await deliveredOutput(context, input, resolved, accepted, {
        claimToken,
        resumedClaim,
        command: resumedCommand,
        ...(operationProgress === undefined
          ? {}
          : { progress: operationProgress }),
      });
    } catch {
      await releaseResumedClaim();
      return { ok: false, error: outcomeUnknown() };
    }

    try {
      const saved = await completeCloudWriteReceipt(context, {
        toolName: TOOL_NAME,
        operationKey: input.idempotencyKey,
        claimToken,
        result: output,
      });
      return storedResult(saved);
    } catch {
      return storedResult(output);
    }
  } catch (error) {
    if (claimToken !== undefined) {
      if (resumedClaim) {
        await releaseRemoteWriteClaim(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        }).catch(() => undefined);
      } else if (!effectOccurred) {
        await abandonCloudWriteReceipt(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        }).catch(() => undefined);
      }
    }
    return {
      ok: false,
      error: effectOccurred ? outcomeUnknown() : sendError(error),
    };
  }
}

function receiptOutput(
  result: unknown,
): ToolServiceOutcome<HostTaskChatSendResult> {
  return storedResult(result);
}

export const managedTaskChatSendRoute: ManagedHostRoute<
  HostTaskChatSendInput,
  HostTaskChatSendResult
> = {
  managed: run,
  managedAuthorizeCollection: async (input, context) => {
    // inspectReceipt re-authorizes a receipt's project before it is returned.
    const inspection = await inspectReceipt(input, context);
    if (inspection.kind === 'return') {
      return inspection.outcome.ok
        ? { ok: true }
        : { ok: false, error: inspection.outcome.error };
    }
    if (inspection.kind === 'pending' && inspection.scope !== null) {
      return { ok: true };
    }
    try {
      const target = await resolveCloudTaskChat(context, input, {
        mode: 'write',
        includeArchived: true,
      });
      return target.ok ? { ok: true } : target;
    } catch {
      return { ok: false, error: unavailable() };
    }
  },
  managedPrepare: async (input, context) => {
    const inspection = await inspectReceipt(input, context);
    if (inspection.kind === 'return') {
      return inspection.outcome.ok
        ? {
            ok: true,
            resolvedTargets: [
              { resourceKind: 'task_chat', displayName: 'Chat' },
            ],
          }
        : { ok: false, error: inspection.outcome.error };
    }
    const planModeError = managedPlanModeRefusal(input.settings);
    if (planModeError !== null) return { ok: false, error: planModeError };
    if (inspection.kind === 'pending' && inspection.scope !== null) {
      return {
        ok: true,
        resolvedTargets: [{ resourceKind: 'task_chat', displayName: 'Chat' }],
      };
    }
    const target = await resolveTarget(
      input,
      context,
      inspection.kind === 'pending',
    );
    if (!target.ok) return target;
    const settings = turnSettings(input);
    if (!settings.ok) return { ok: false, error: settings.error };
    return {
      ok: true,
      resolvedTargets: [{ resourceKind: 'task_chat', displayName: 'Chat' }],
    };
  },
  managedReconcile: async (input, context) => {
    const inspection = await inspectReceipt(input, context);
    if (inspection.kind === 'return') {
      return inspection.outcome.ok
        ? toolSuccessResult(inspection.outcome.output, inspection.outcome.text)
        : toolErrorResult(inspection.outcome.error);
    }
    if (inspection.kind === 'pending' && inspection.scope !== null) {
      return null;
    }
    try {
      const target = await resolveCloudTaskChat(context, input, {
        mode: 'write',
        includeArchived: true,
      });
      if (!target.ok) return toolErrorResult(target.error);
      const row = await (context.db ?? prisma).agentCloudWriteReceipt.findFirst(
        {
          where: {
            agentConnectionId: context.connection.id,
            toolName: TOOL_NAME,
            operationKey: input.idempotencyKey,
          },
          select: { argumentsHash: true, status: true, resultJson: true },
        },
      );
      if (row === null) return null;
      if (row.argumentsHash !== canonicalArguments(input)) {
        return toolErrorResult(
          toolError(
            'idempotency_conflict',
            'This idempotency key was used for a different chat message.',
          ),
        );
      }
      if (row.status !== 'COMPLETED') return null;
      const saved = receiptOutput(row.resultJson);
      return saved.ok
        ? toolSuccessResult(saved.output, saved.text)
        : toolErrorResult(saved.error);
    } catch {
      return toolErrorResult(unavailable());
    }
  },
};
