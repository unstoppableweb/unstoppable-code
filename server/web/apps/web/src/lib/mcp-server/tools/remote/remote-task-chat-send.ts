import {
  taskChatSendResultSchema,
  type ChatSettings,
} from '@canopy/protocol/portable-tasks';
import type {
  RemoteControlChatAgentProviderType,
  RemoteControlChatSetModelPayload,
  RemoteControlChatSetPluginSelectionsPayload,
  RemoteControlChatTabPluginSelections,
} from '@canopy/protocol/remote-control/shell';
import {
  readChatSendReceipt,
  type ChatSendReceipt,
} from '@/lib/remote-control/chat-send-receipt';
import {
  deterministicCloudWriteId,
  cloudWriteArgumentsHash,
} from '../../cloud-write-receipts';
import { safeDisplayName } from '../../display-name';
import type { ConnectedHostRoute } from '../../host-tool';
import type {
  HostTaskChatSendInput,
  HostTaskChatSendResult,
} from '../../host-wire/task-chat';
import type { ResolvedRemote } from '../../remotes/types';
import { directUnsupportedError } from '../../remotes/direct/call-session';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
} from '../../tool-errors';
import type {
  ResolvedConfirmationTarget,
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import {
  abandonConnectedChatWrite,
  claimConnectedChatWrite,
  completeConnectedChatWrite,
  connectedChatAddress,
  connectedChatOrganizationReconcile,
  connectedQueueRowBySupersededMessage,
  connectedChatRefusal,
  connectedChatWriteIdempotencyConflict,
  connectedChatWriteInProgressError,
  connectedChatWriteReceiptId,
  readConnectedChatWriteCommandPlan,
  readConnectedChatWritePluginSelections,
  connectedChatWriteStep,
  connectedChatWriteUnknownError,
  isRecord,
  mintConnectedChatEntityId,
  nonEmptyString,
  reconcileConnectedChatWrite,
  refreshConnectedChatWriteTarget,
  releaseConnectedChatWriteClaim,
  resolveConnectedChatWriteTarget,
  writeConnectedChatWriteCommandPlan,
} from './chat-write-support';
import type {
  ConnectedChatWriteCommandEnvelope,
  ConnectedChatWriteCommandEnvelopeSnapshot,
  ConnectedChatWriteCommandPlan,
  ConnectedChatWriteTarget,
  ConnectedWriteStep,
} from './chat-write-support';
import { remoteNotFound } from './projection';
import { connectedReceipt } from './connected-receipt';
import {
  ConnectedCommandEnvelopeConflictError,
  verifyConnectedCommandEnvelope,
} from './create-support';
import { authorizeConnectedChatCollection } from './collection-authorization';
import {
  type ConnectedTaskKind,
  connectedProviderType,
  connectedChatSendSettingsRefusal,
  connectedChatSettingsToSend,
} from './chat-settings';
import { resolveConnectedChatPluginSelections } from './chat-update-support';
import {
  connectedWorktreeModelProviderRefusal,
  connectedRequestedModelPluginProvider,
} from './worktree-model-provider';

const OPERATION = 'task_chat_send';
const SUCCESS_TEXT = 'Sent a message to chat.';

type PreparedSend = {
  type: 'portal.chat.send' | 'portal.standalone_chat.send';
  target: Record<string, string>;
  payload: Record<string, unknown>;
  userMessageId: string;
  derived: Record<string, unknown>;
};

function canonicalArguments(
  input: HostTaskChatSendInput,
  remote: ResolvedRemote,
) {
  return {
    remoteId: remote.remoteId,
    taskId: input.taskId,
    chatId: input.chatId,
    text: input.text,
    delivery: input.delivery,
    settings: input.settings ?? null,
  };
}

async function pluginSelectionsForSend(
  input: HostTaskChatSendInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  target: ConnectedChatWriteTarget,
  requestedProviderType?: RemoteControlChatAgentProviderType,
): Promise<
  | { ok: true; selections: RemoteControlChatTabPluginSelections | undefined }
  | { ok: false; error: ReturnType<typeof toolError> }
> {
  const itemIds = input.settings?.plugins;
  if (itemIds === undefined) return { ok: true, selections: undefined };
  const local = target.loaded.local;
  const projectId = local.localWorkspaceId;
  if (projectId === null || projectId.length === 0) {
    return { ok: false, error: remoteNotFound().error };
  }
  let providerType = requestedProviderType;
  if (
    providerType === undefined &&
    input.settings?.model !== undefined &&
    itemIds.length > 0
  ) {
    const resolved = await connectedRequestedModelPluginProvider(
      input.settings,
      { host: input.host, projectId: target.loaded.task.projectId },
      context,
      remote,
      local.kind === 'worktree' ? input.settings.providerType : undefined,
    );
    if (!resolved.ok) return resolved;
    providerType = resolved.providerType;
  }
  if (providerType === undefined) {
    const provider = connectedProviderType(
      input.settings?.providerType ?? target.loaded.chat.settings.providerType,
    );
    if (provider.ok) providerType = provider.providerType;
  }
  const resolved = await resolveConnectedChatPluginSelections(
    context,
    remote,
    projectId,
    itemIds,
    providerType,
  );
  return resolved.ok ? { ok: true, selections: resolved.selections } : resolved;
}

async function commandPlanForStep(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  claimToken: string,
  envelope: ConnectedChatWriteCommandEnvelope,
): Promise<
  | { ok: true; envelope: ConnectedChatWriteCommandEnvelope }
  | { ok: false; conflict: boolean }
> {
  const result = await commandPlanForSteps(context, operationKey, claimToken, [
    envelope,
  ]);
  return result.ok
    ? { ok: true, envelope: result.envelopes[0] ?? envelope }
    : result;
}

async function commandPlanForSteps(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  claimToken: string,
  envelopes: readonly ConnectedChatWriteCommandEnvelope[],
): Promise<
  | { ok: true; envelopes: readonly ConnectedChatWriteCommandEnvelope[] }
  | { ok: false; conflict: boolean }
> {
  const first = envelopes[0];
  if (first === undefined) return { ok: true, envelopes };
  try {
    const current = await readConnectedChatWriteCommandPlan(
      context,
      OPERATION,
      operationKey,
      claimToken,
    );
    if (current.kind === 'invalid') return { ok: false, conflict: false };
    if (
      current.kind === 'saved' &&
      current.plan.projectId !== first.projectId
    ) {
      return { ok: false, conflict: true };
    }
    const plan = await writeConnectedChatWriteCommandPlan(
      context,
      OPERATION,
      operationKey,
      claimToken,
      {
        projectId: first.projectId,
        envelopes,
        metadata: { route: OPERATION },
      },
    );
    return plan === null ||
      envelopes.some(
        (envelope) => plan.envelopes[envelope.stepKey] === undefined,
      )
      ? { ok: false, conflict: false }
      : { ok: true, envelopes };
  } catch (error) {
    return {
      ok: false,
      conflict: error instanceof ConnectedCommandEnvelopeConflictError,
    };
  }
}

function validateSettings(
  input: HostTaskChatSendInput,
  taskKind: ConnectedTaskKind,
): ReturnType<typeof toolError> | null {
  return connectedChatSendSettingsRefusal(input.settings, taskKind);
}

async function worktreeProviderRefusal(
  input: HostTaskChatSendInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  target: ConnectedChatWriteTarget,
): Promise<ReturnType<typeof toolError> | null> {
  if (
    target.loaded.local.kind !== 'worktree' ||
    input.settings?.providerType === undefined ||
    input.settings.model === undefined ||
    (input.settings.plugins?.length ?? 0) > 0
  ) {
    return null;
  }
  return connectedWorktreeModelProviderRefusal(
    input.settings,
    { host: input.host, projectId: target.loaded.task.projectId },
    context,
    remote,
  );
}

async function requestedPluginProvider(
  input: HostTaskChatSendInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  target: ConnectedChatWriteTarget,
): Promise<
  | { ok: true; providerType: RemoteControlChatAgentProviderType | undefined }
  | { ok: false; error: ReturnType<typeof toolError> }
> {
  if (
    input.settings?.model === undefined ||
    (input.settings.plugins?.length ?? 0) === 0
  ) {
    return { ok: true, providerType: undefined };
  }
  const assertion =
    target.loaded.local.kind === 'worktree'
      ? input.settings.providerType
      : undefined;
  const resolved = await connectedRequestedModelPluginProvider(
    input.settings,
    { host: input.host, projectId: target.loaded.task.projectId },
    context,
    remote,
    assertion,
  );
  return resolved;
}

function worktreeSettingEnvelopes(
  input: HostTaskChatSendInput,
  target: ConnectedChatWriteTarget,
  pluginSelections: RemoteControlChatTabPluginSelections | undefined,
): ConnectedChatWriteCommandEnvelope[] | null {
  const local = target.loaded.local;
  if (local.kind !== 'worktree') return [];
  const address = connectedChatAddress(target.loaded);
  if (
    address === null ||
    local.localWorkspaceId === null ||
    local.localWorktreeId === null
  ) {
    return null;
  }
  const derived = {
    localWorkspaceId: local.localWorkspaceId,
    localWorktreeId: local.localWorktreeId,
    localChatId: local.localChatId,
  };
  const envelopes: ConnectedChatWriteCommandEnvelope[] = [];
  if (input.settings?.model !== undefined) {
    const payload = {
      projectId: local.localWorkspaceId,
      worktreeId: local.localWorktreeId,
      chatId: local.localChatId,
      model: input.settings.model,
      selectionMode: 'manual',
    } satisfies RemoteControlChatSetModelPayload;
    envelopes.push({
      projectId: target.loaded.task.projectId,
      stepKey: 'send-set-model',
      type: 'portal.chat.set_model',
      target: address.target,
      payload,
      derived,
    });
  }
  if (input.settings?.plugins !== undefined) {
    if (pluginSelections === undefined) return null;
    const payload = {
      projectId: local.localWorkspaceId,
      worktreeId: local.localWorktreeId,
      chatId: local.localChatId,
      selections: pluginSelections,
    } satisfies RemoteControlChatSetPluginSelectionsPayload;
    envelopes.push({
      projectId: target.loaded.task.projectId,
      stepKey: 'send-set-plugins',
      type: 'portal.chat.set_plugin_selections',
      target: address.target,
      payload,
      derived: { ...derived, selections: pluginSelections },
    });
  }
  return envelopes;
}

function savedWorktreeSettingEnvelopes(
  input: HostTaskChatSendInput,
  plan: ConnectedChatWriteCommandPlan,
): ConnectedChatWriteCommandEnvelope[] | null {
  if (
    plan.envelopes.send_message?.snapshot.type === 'portal.standalone_chat.send'
  ) {
    return plan.envelopes['send-set-model'] === undefined &&
      plan.envelopes['send-set-plugins'] === undefined
      ? []
      : null;
  }
  const envelopes: ConnectedChatWriteCommandEnvelope[] = [];
  const model = plan.envelopes['send-set-model'];
  if ((input.settings?.model !== undefined) !== (model !== undefined)) {
    return null;
  }
  if (model !== undefined) {
    const localWorkspaceId = nonEmptyString(model.derived.localWorkspaceId);
    const localWorktreeId = nonEmptyString(model.derived.localWorktreeId);
    const localChatId = nonEmptyString(model.derived.localChatId);
    if (
      model.snapshot.type !== 'portal.chat.set_model' ||
      input.settings?.model === undefined ||
      localWorkspaceId === null ||
      localWorktreeId === null ||
      localChatId === null
    ) {
      return null;
    }
    const payload = {
      projectId: localWorkspaceId,
      worktreeId: localWorktreeId,
      chatId: localChatId,
      model: input.settings.model,
      selectionMode: 'manual',
    } satisfies RemoteControlChatSetModelPayload;
    if (
      !verifyConnectedCommandEnvelope(model.snapshot, {
        type: 'portal.chat.set_model',
        target: model.snapshot.target,
        payload,
      })
    ) {
      return null;
    }
    envelopes.push({
      projectId: plan.projectId,
      stepKey: 'send-set-model',
      type: 'portal.chat.set_model',
      target: model.snapshot.target,
      payload,
      derived: model.derived,
    });
  }
  const plugins = plan.envelopes['send-set-plugins'];
  if ((input.settings?.plugins !== undefined) !== (plugins !== undefined)) {
    return null;
  }
  if (plugins !== undefined) {
    const localWorkspaceId = nonEmptyString(plugins.derived.localWorkspaceId);
    const localWorktreeId = nonEmptyString(plugins.derived.localWorktreeId);
    const localChatId = nonEmptyString(plugins.derived.localChatId);
    const selections = readConnectedChatWritePluginSelections(
      plugins.derived.selections,
    );
    if (
      plugins.snapshot.type !== 'portal.chat.set_plugin_selections' ||
      input.settings?.plugins === undefined ||
      localWorkspaceId === null ||
      localWorktreeId === null ||
      localChatId === null ||
      selections === null
    ) {
      return null;
    }
    const payload = {
      projectId: localWorkspaceId,
      worktreeId: localWorktreeId,
      chatId: localChatId,
      selections,
    } satisfies RemoteControlChatSetPluginSelectionsPayload;
    if (
      !verifyConnectedCommandEnvelope(plugins.snapshot, {
        type: 'portal.chat.set_plugin_selections',
        target: plugins.snapshot.target,
        payload,
      })
    ) {
      return null;
    }
    envelopes.push({
      projectId: plan.projectId,
      stepKey: 'send-set-plugins',
      type: 'portal.chat.set_plugin_selections',
      target: plugins.snapshot.target,
      payload,
      derived: plugins.derived,
    });
  }
  return envelopes;
}

function sendSetterFailure(
  envelope: ConnectedChatWriteCommandEnvelope,
): ReturnType<typeof toolError> {
  return toolError(
    'failed_precondition',
    'The requested chat setting could not be applied, so the message was not sent.',
    {
      details: {
        command_step: envelope.stepKey,
        command_type: envelope.type,
        send_dispatched: false,
      },
    },
  );
}

async function applyWorktreeSettingEnvelopes(
  input: HostTaskChatSendInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  operationKey: string,
  claimToken: string,
  envelopes: readonly ConnectedChatWriteCommandEnvelope[],
): Promise<{ ok: true } | { ok: false; error: ReturnType<typeof toolError> }> {
  for (const envelope of envelopes) {
    const result = await connectedChatWriteStep(context, remote, {
      operation: OPERATION,
      operationKey,
      claimToken,
      stepKey: envelope.stepKey,
      type: envelope.type,
      target: envelope.target,
      payload: envelope.payload,
      deadline: new Date(Date.now() + 25_000),
    });
    if (result.kind === 'pending') {
      return {
        ok: false,
        error: result.outcomeUnknown
          ? connectedChatWriteUnknownError(context, OPERATION, operationKey)
          : connectedChatWriteInProgressError(
              context,
              OPERATION,
              operationKey,
              input.taskId,
            ),
      };
    }
    if (
      result.kind === 'failed' ||
      result.kind === 'undelivered' ||
      (isRecord(result.response) && result.response.ok === false)
    ) {
      return { ok: false, error: sendSetterFailure(envelope) };
    }
  }
  return { ok: true };
}

function prepareSend(
  input: HostTaskChatSendInput,
  context: ServerAuthorizedToolContext,
  local: Pick<
    ConnectedChatWriteTarget['loaded']['local'],
    'kind' | 'localWorkspaceId' | 'localWorktreeId' | 'localChatId'
  >,
  pluginSelections?: RemoteControlChatTabPluginSelections,
  saved?: ConnectedChatWriteCommandEnvelopeSnapshot,
  splitWorktreeSettings = false,
):
  | { ok: true; send: PreparedSend }
  | { ok: false; error: ReturnType<typeof toolError> } {
  if (input.text.trim().length === 0) {
    return {
      ok: false,
      error: toolError('invalid_argument', 'A chat message cannot be blank.'),
    };
  }
  const settingsError = validateSettings(
    input,
    local.kind === 'standalone' ? 'work_entry' : 'worktree',
  );
  if (settingsError !== null) return { ok: false, error: settingsError };
  const savedDerived = saved?.derived ?? {};
  const localWorkspaceId =
    saved === undefined
      ? local.localWorkspaceId
      : nonEmptyString(savedDerived.localWorkspaceId);
  const localChatId =
    saved === undefined
      ? local.localChatId
      : nonEmptyString(savedDerived.localChatId);
  const localWorktreeId =
    saved === undefined || local.kind === 'standalone'
      ? local.localWorktreeId
      : nonEmptyString(savedDerived.localWorktreeId);
  const userMessageId =
    saved === undefined
      ? deterministicCloudWriteId(context, {
          toolName: OPERATION,
          operationKey: input.idempotencyKey,
          purpose: 'user-message',
        })
      : nonEmptyString(savedDerived.userMessageId);
  if (
    localWorkspaceId === null ||
    localWorkspaceId.length === 0 ||
    localChatId === null ||
    localChatId.length === 0 ||
    userMessageId === null
  ) {
    return {
      ok: false,
      error:
        saved === undefined
          ? remoteNotFound().error
          : connectedChatWriteIdempotencyConflict(),
    };
  }
  let effectiveSelections = pluginSelections;
  if (saved !== undefined) {
    effectiveSelections = undefined;
    if (input.settings?.plugins !== undefined && !splitWorktreeSettings) {
      const savedSelections = readConnectedChatWritePluginSelections(
        savedDerived.pluginSelections,
      );
      if (savedSelections === null) {
        return {
          ok: false,
          error: connectedChatWriteIdempotencyConflict(),
        };
      }
      effectiveSelections = savedSelections;
    }
  }
  const sendSettings: ChatSettings | undefined =
    splitWorktreeSettings && local.kind === 'worktree'
      ? {
          ...(input.settings?.thinkingLevel === undefined
            ? {}
            : { thinkingLevel: input.settings.thinkingLevel }),
          ...(input.settings?.speed === undefined
            ? {}
            : { speed: input.settings.speed }),
          ...(input.settings?.planMode === undefined
            ? {}
            : { planMode: input.settings.planMode }),
          ...(input.settings?.auto === true ? { auto: true as const } : {}),
        }
      : input.settings;
  const translated = connectedChatSettingsToSend(
    sendSettings,
    splitWorktreeSettings && local.kind === 'worktree'
      ? undefined
      : effectiveSelections,
  );
  if (!translated.ok) return translated;
  const derived: Record<string, unknown> = {
    localWorkspaceId,
    localChatId,
    userMessageId,
    ...(local.kind === 'worktree' && localWorktreeId !== null
      ? { localWorktreeId }
      : {}),
    ...(effectiveSelections === undefined ||
    (splitWorktreeSettings && local.kind === 'worktree')
      ? {}
      : { pluginSelections: effectiveSelections }),
  };
  const settings = translated.value;
  if (local.kind === 'standalone') {
    const standaloneTarget = saved?.snapshot.target ?? {
      standaloneChatLocalId: localChatId,
    };
    return {
      ok: true,
      send: {
        type: 'portal.standalone_chat.send',
        target: standaloneTarget,
        payload: {
          projectLocalId: localWorkspaceId,
          chatId: localChatId,
          userMessageId,
          message: input.text,
          ...(settings.model === undefined ? {} : { model: settings.model }),
          ...(settings.providerType === undefined
            ? {}
            : { providerType: settings.providerType }),
          ...(settings.modelConfig === undefined
            ? {}
            : { modelConfig: settings.modelConfig }),
        },
        userMessageId,
        derived,
      },
    };
  }
  if (localWorktreeId === null || localWorktreeId.length === 0) {
    return { ok: false, error: remoteNotFound().error };
  }
  const worktreeTarget = saved?.snapshot.target ?? {
    workspaceLocalId: localWorkspaceId,
    worktreeLocalId: localWorktreeId,
    chatLocalId: localChatId,
  };
  return {
    ok: true,
    send: {
      type: 'portal.chat.send',
      target: worktreeTarget,
      payload: {
        projectId: localWorkspaceId,
        worktreeId: localWorktreeId,
        chatId: localChatId,
        userMessageId,
        text: input.text,
        ...(settings.model === undefined ? {} : { model: settings.model }),
        ...(settings.providerType === undefined
          ? {}
          : { providerType: settings.providerType }),
        ...(settings.modelConfig === undefined
          ? {}
          : { modelConfig: settings.modelConfig }),
        ...(settings.planMode === undefined
          ? {}
          : { planMode: settings.planMode }),
        ...(settings.modelSelectionMode === undefined
          ? {}
          : { modelSelectionMode: settings.modelSelectionMode }),
        ...(settings.pluginSelections === undefined
          ? {}
          : { pluginSelections: settings.pluginSelections }),
      },
      userMessageId,
      derived,
    },
  };
}

/**
 * The command a send step puts on the wire. Directly, a Work Entry chat is
 * addressed like any chat on the computer, by its cowork project and Work
 * Entry. The saved envelope keeps the standalone send, so a retry rebuilds
 * and verifies the same send.
 */
function wireSend(
  remote: ResolvedRemote,
  send: Pick<ConnectedChatWriteCommandEnvelope, 'type' | 'target' | 'payload'>,
  derived: Readonly<Record<string, unknown>>,
): Pick<ConnectedChatWriteCommandEnvelope, 'type' | 'target' | 'payload'> {
  const worktreeId = nonEmptyString(derived.directWorkEntryId);
  const projectId = nonEmptyString(send.payload.projectLocalId);
  const chatId = nonEmptyString(send.payload.chatId);
  if (
    send.type !== 'portal.standalone_chat.send' ||
    worktreeId === null ||
    projectId === null ||
    chatId === null
  ) {
    return { type: send.type, target: send.target, payload: send.payload };
  }
  return {
    type: 'portal.chat.send',
    target: {
      workspaceLocalId: projectId,
      worktreeLocalId: worktreeId,
      chatLocalId: chatId,
    },
    payload: {
      projectId,
      worktreeId,
      chatId,
      userMessageId: send.payload.userMessageId,
      text: send.payload.message,
    },
  };
}

function prepareSavedSend(
  input: HostTaskChatSendInput,
  context: ServerAuthorizedToolContext,
  saved: ConnectedChatWriteCommandEnvelopeSnapshot,
  splitWorktreeSettings: boolean,
): ReturnType<typeof prepareSend> {
  const type = saved.snapshot.type;
  if (type !== 'portal.chat.send' && type !== 'portal.standalone_chat.send') {
    return { ok: false, error: connectedChatWriteIdempotencyConflict() };
  }
  return prepareSend(
    input,
    context,
    {
      kind: type === 'portal.chat.send' ? 'worktree' : 'standalone',
      localWorkspaceId: nonEmptyString(saved.derived.localWorkspaceId),
      localWorktreeId: nonEmptyString(saved.derived.localWorktreeId),
      localChatId: nonEmptyString(saved.derived.localChatId) ?? '',
    },
    undefined,
    saved,
    splitWorktreeSettings,
  );
}

function sendDelivery(
  result: Readonly<Record<string, unknown>>,
): 'accepted' | 'queued' | null {
  if (
    (result.delivery !== undefined &&
      result.delivery !== 'accepted' &&
      result.delivery !== 'started' &&
      result.delivery !== 'queued') ||
    (result.queued !== undefined && typeof result.queued !== 'boolean') ||
    (result.delivery !== undefined &&
      result.queued !== undefined &&
      (result.delivery === 'queued') !== result.queued)
  ) {
    return null;
  }
  return result.delivery === 'queued' || result.queued === true
    ? 'queued'
    : 'accepted';
}

function sendMessageLocalId(
  receipt: ChatSendReceipt,
  fallback: string,
): string | null {
  return (
    nonEmptyString(receipt.result.messageId) ??
    nonEmptyString(receipt.result.userMessageId) ??
    fallback
  );
}

function sentMessageIsPresent(
  loaded: ConnectedChatWriteTarget['loaded'],
  localMessageId: string,
): boolean {
  const messageIsPresent =
    loaded.handle?.snapshot.chatMessages?.some(
      (message) =>
        message.chatId === loaded.local.localChatId &&
        message.messageId === localMessageId &&
        message.role === 'user',
    ) ?? false;
  const lastTurn = loaded.local.lastTurn;
  const turnMessageId = isRecord(lastTurn)
    ? nonEmptyString(lastTurn.userMessageId)
    : null;
  return messageIsPresent || turnMessageId === localMessageId;
}

function outputFor(
  input: HostTaskChatSendInput,
  context: ServerAuthorizedToolContext,
  projectId: string,
  operationKey: string,
  delivery: 'started' | 'queued' | 'steered' | 'interrupting',
  messageId: string,
  queuedMessageId?: string,
  steerRefusal?: { code: string; summary: string },
): HostTaskChatSendResult {
  return taskChatSendResultSchema.parse({
    host: input.host,
    taskId: input.taskId,
    chatId: input.chatId,
    delivery,
    messageId,
    ...(queuedMessageId === undefined ? {} : { queuedMessageId }),
    ...(steerRefusal === undefined ? {} : { steerRefusal }),
    receipt: connectedReceipt(context, {
      operation: OPERATION,
      operationKey,
      receiptId: connectedChatWriteReceiptId(context, OPERATION, operationKey),
      projectId,
      taskId: input.taskId,
      chatId: input.chatId,
      messageId,
      queuedMessageId: queuedMessageId ?? null,
      delivery,
    }),
  });
}

function storedResult(value: unknown): HostTaskChatSendResult | null {
  const parsed = taskChatSendResultSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function confirmationTargets(
  target: ConnectedChatWriteTarget,
): ResolvedConfirmationTarget[] {
  return [
    {
      resourceKind: 'remote_task',
      displayName: safeDisplayName(target.loaded.task.title),
    },
    {
      resourceKind: 'remote_task_chat',
      displayName: safeDisplayName(target.loaded.chat.title),
    },
  ];
}

/**
 * A computer connected for agents takes a queued message, optionally with the
 * chat's plugins (CAN-7445): like Portal, a worktree chat's plugins are set
 * by a `send-set-plugins` step before the send, and a Work Entry chat keeps
 * refusing them (S10). Other settings, steer and interrupt are not available.
 */
function directSendRefusal(
  input: HostTaskChatSendInput,
): ReturnType<typeof toolError> | null {
  const settings = input.settings;
  const unsupportedSetting =
    settings !== undefined &&
    Object.entries(settings).some(
      ([key, value]) => key !== 'plugins' && value !== undefined,
    );
  return input.delivery !== 'queue' || unsupportedSetting
    ? directUnsupportedError('Sending with settings, steer or interrupt')
    : null;
}

async function prepare(
  input: HostTaskChatSendInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolPrepareResult> {
  const directRefusal = directSendRefusal(input);
  if (directRefusal !== null) return { ok: false, error: directRefusal };
  const authorization = await authorizeConnectedChatCollection(
    input,
    context,
    remote,
  );
  if (!authorization.ok) return authorization;
  const receipt = await reconcileConnectedChatWrite(
    context,
    OPERATION,
    input.idempotencyKey,
    cloudWriteArgumentsHash(canonicalArguments(input, remote)),
  );
  if (receipt.kind === 'conflict') {
    return {
      ok: false,
      error: toolError(
        'idempotency_conflict',
        'This idempotency key was used for a different chat operation.',
      ),
    };
  }
  if (receipt.kind === 'completed' || receipt.kind === 'pending') {
    if (receipt.kind === 'completed' && storedResult(receipt.result) === null) {
      return {
        ok: false,
        error: toolError(
          'internal_error',
          'The saved chat send receipt could not be read.',
        ),
      };
    }
    return {
      ok: true,
      resolvedTargets: [
        { resourceKind: 'remote_task', displayName: 'Task' },
        { resourceKind: 'remote_task_chat', displayName: 'Chat' },
      ],
    };
  }
  const resolved = await resolveConnectedChatWriteTarget(
    context,
    remote,
    input,
  );
  if (!resolved.ok) return resolved;
  const settingsRefusal = validateSettings(
    input,
    resolved.target.loaded.local.kind === 'standalone'
      ? 'work_entry'
      : 'worktree',
  );
  if (settingsRefusal !== null) {
    return { ok: false, error: settingsRefusal };
  }
  const pluginProvider = await requestedPluginProvider(
    input,
    context,
    remote,
    resolved.target,
  );
  if (!pluginProvider.ok) return pluginProvider;
  const providerRefusal = await worktreeProviderRefusal(
    input,
    context,
    remote,
    resolved.target,
  );
  if (providerRefusal !== null) {
    return { ok: false, error: providerRefusal };
  }
  const plugins = await pluginSelectionsForSend(
    input,
    context,
    remote,
    resolved.target,
    pluginProvider.providerType,
  );
  if (!plugins.ok) return plugins;
  const prepared = prepareSend(
    input,
    context,
    resolved.target.loaded.local,
    plugins.selections,
  );
  if (!prepared.ok) return prepared;
  return { ok: true, resolvedTargets: confirmationTargets(resolved.target) };
}

async function reconcile(
  input: HostTaskChatSendInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
) {
  const organizationResult = connectedChatOrganizationReconcile(input);
  if (organizationResult !== null) return organizationResult;
  const operationKey = input.idempotencyKey;
  const receipt = await reconcileConnectedChatWrite(
    context,
    OPERATION,
    operationKey,
    cloudWriteArgumentsHash(canonicalArguments(input, remote)),
  );
  if (receipt.kind === 'conflict') {
    return toolErrorResult(
      toolError(
        'idempotency_conflict',
        'This idempotency key was used for a different chat operation.',
      ),
    );
  }
  if (receipt.kind !== 'completed') return null;
  const output = storedResult(receipt.result);
  return output === null
    ? toolErrorResult(
        toolError(
          'internal_error',
          'The saved chat send receipt could not be read.',
        ),
      )
    : toolSuccessResult(output, SUCCESS_TEXT);
}

async function releasePending(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  claimToken: string,
  error: ReturnType<typeof toolError>,
): Promise<{ ok: false; error: ReturnType<typeof toolError> }> {
  try {
    await releaseConnectedChatWriteClaim(
      context,
      OPERATION,
      operationKey,
      claimToken,
    );
    return { ok: false, error };
  } catch {
    return {
      ok: false,
      error: connectedChatWriteUnknownError(context, OPERATION, operationKey),
    };
  }
}

async function abandon(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  claimToken: string,
): Promise<boolean> {
  try {
    await abandonConnectedChatWrite(
      context,
      OPERATION,
      operationKey,
      claimToken,
    );
    return true;
  } catch {
    return false;
  }
}

async function complete(
  input: HostTaskChatSendInput,
  context: ServerAuthorizedToolContext,
  projectId: string,
  operationKey: string,
  claimToken: string,
  delivery: 'started' | 'queued' | 'steered' | 'interrupting',
  messageId: string,
  queuedMessageId?: string,
  steerRefusal?: { code: string; summary: string },
): Promise<
  | { ok: true; output: HostTaskChatSendResult; text: string }
  | { ok: false; error: ReturnType<typeof toolError> }
> {
  const output = outputFor(
    input,
    context,
    projectId,
    operationKey,
    delivery,
    messageId,
    queuedMessageId,
    steerRefusal,
  );
  try {
    const result = await completeConnectedChatWrite(
      context,
      OPERATION,
      operationKey,
      claimToken,
      output,
    );
    const stored = storedResult(result);
    return stored === null
      ? {
          ok: false,
          error: connectedChatWriteUnknownError(
            context,
            OPERATION,
            operationKey,
          ),
        }
      : { ok: true, output: stored, text: SUCCESS_TEXT };
  } catch {
    return {
      ok: false,
      error: connectedChatWriteUnknownError(context, OPERATION, operationKey),
    };
  }
}

async function resumeSavedQueueControl(
  input: HostTaskChatSendInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  claimToken: string,
  plan: ConnectedChatWriteCommandPlan,
  sent: PreparedSend,
  localMessageId: string,
): Promise<Awaited<ReturnType<typeof complete>> | null> {
  if (input.delivery === 'queue') return null;
  const steering = input.delivery === 'steer';
  const stepKey = steering ? 'steer_message' : 'interrupt_message';
  const saved = plan.envelopes[stepKey];
  if (saved === undefined) return null;
  const localWorkspaceId = nonEmptyString(saved.derived.localWorkspaceId);
  const localWorktreeId = nonEmptyString(saved.derived.localWorktreeId);
  const localChatId = nonEmptyString(saved.derived.localChatId);
  const localQueueId = nonEmptyString(saved.derived.localQueueId);
  const operationKey = input.idempotencyKey;
  // A standalone send carries no worktree; its control routes by the Work Entry.
  const standalone = sent.type === 'portal.standalone_chat.send';
  if (
    localWorkspaceId === null ||
    localWorktreeId === null ||
    localChatId === null ||
    localQueueId === null ||
    localWorkspaceId !== sent.derived.localWorkspaceId ||
    (!standalone && localWorktreeId !== sent.derived.localWorktreeId) ||
    localChatId !== sent.derived.localChatId
  ) {
    return releasePending(
      context,
      operationKey,
      claimToken,
      connectedChatWriteIdempotencyConflict(),
    );
  }
  const type = steering ? 'portal.chat.queue.steer' : 'portal.chat.queue.force';
  const payload = {
    projectId: localWorkspaceId,
    worktreeId: localWorktreeId,
    chatId: localChatId,
    entryId: localQueueId,
  };
  if (
    !verifyConnectedCommandEnvelope(saved.snapshot, {
      type,
      target: saved.snapshot.target,
      payload,
    })
  ) {
    return releasePending(
      context,
      operationKey,
      claimToken,
      connectedChatWriteIdempotencyConflict(),
    );
  }
  const control = await connectedChatWriteStep(context, remote, {
    operation: OPERATION,
    operationKey,
    claimToken,
    stepKey,
    type,
    target: saved.snapshot.target,
    payload,
    deadline: new Date(Date.now() + 25_000),
  });
  if (control.kind === 'pending') {
    return releasePending(
      context,
      operationKey,
      claimToken,
      control.outcomeUnknown
        ? connectedChatWriteUnknownError(context, OPERATION, operationKey)
        : connectedChatWriteInProgressError(
            context,
            OPERATION,
            operationKey,
            input.taskId,
          ),
    );
  }
  const refusal =
    control.kind === 'failed' && steering
      ? connectedChatRefusal(control.response)
      : undefined;
  if (
    (control.kind !== 'completed' && refusal === undefined) ||
    (isRecord(control.response) &&
      control.response.ok === false &&
      refusal === undefined)
  ) {
    return releasePending(
      context,
      operationKey,
      claimToken,
      toolError(
        'failed_precondition',
        'The host could not apply the requested message control.',
      ),
    );
  }
  const scope = {
    local: standalone
      ? {
          kind: 'standalone' as const,
          localWorkspaceId,
          localWorktreeId: null,
          localChatId,
        }
      : {
          kind: 'worktree' as const,
          localWorkspaceId,
          localWorktreeId,
          localChatId,
        },
  };
  const messageId = await mintConnectedChatEntityId(
    context,
    remote,
    scope,
    'MESSAGE',
    localMessageId,
  );
  const queuedMessageId = await mintConnectedChatEntityId(
    context,
    remote,
    scope,
    'MESSAGE',
    localQueueId,
  );
  return messageId === null || queuedMessageId === null
    ? releasePending(
        context,
        operationKey,
        claimToken,
        connectedChatWriteUnknownError(context, OPERATION, operationKey),
      )
    : complete(
        input,
        context,
        plan.projectId,
        operationKey,
        claimToken,
        refusal === undefined
          ? steering
            ? 'steered'
            : 'interrupting'
          : 'queued',
        messageId,
        queuedMessageId,
        refusal,
      );
}

async function run(
  input: HostTaskChatSendInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<
  | { ok: true; output: HostTaskChatSendResult; text: string }
  | { ok: false; error: ReturnType<typeof toolError> }
> {
  const directRefusal = directSendRefusal(input);
  if (directRefusal !== null) return { ok: false, error: directRefusal };
  const operationKey = input.idempotencyKey;
  let claimToken: string | null = null;
  let target: ConnectedChatWriteTarget;
  let prepared: PreparedSend;
  let cachedPreflightTarget: ConnectedChatWriteTarget | null = null;
  let cachedPluginProviderType: RemoteControlChatAgentProviderType | undefined;
  try {
    const authorization = await authorizeConnectedChatCollection(
      input,
      context,
      remote,
    );
    if (!authorization.ok) return authorization;
    const existing = await reconcileConnectedChatWrite(
      context,
      OPERATION,
      operationKey,
      cloudWriteArgumentsHash(canonicalArguments(input, remote)),
    );
    if (existing.kind === 'conflict') {
      return {
        ok: false,
        error: toolError(
          'idempotency_conflict',
          'This idempotency key was used for a different chat operation.',
        ),
      };
    }
    if (existing.kind === 'completed') {
      const output = storedResult(existing.result);
      return output === null
        ? {
            ok: false,
            error: connectedChatWriteUnknownError(
              context,
              OPERATION,
              operationKey,
            ),
          }
        : { ok: true, output, text: SUCCESS_TEXT };
    }

    if (
      existing.kind === 'missing' &&
      input.settings?.model !== undefined &&
      (input.settings.plugins?.length ?? 0) > 0
    ) {
      const preflight = await resolveConnectedChatWriteTarget(
        context,
        remote,
        input,
      );
      if (!preflight.ok) return preflight;
      const settingsRefusal = validateSettings(
        input,
        preflight.target.loaded.local.kind === 'standalone'
          ? 'work_entry'
          : 'worktree',
      );
      if (settingsRefusal !== null) {
        return { ok: false, error: settingsRefusal };
      }
      const provider = await requestedPluginProvider(
        input,
        context,
        remote,
        preflight.target,
      );
      if (!provider.ok) return provider;
      cachedPreflightTarget = preflight.target;
      cachedPluginProviderType = provider.providerType;
    }

    const claim = await claimConnectedChatWrite(
      context,
      OPERATION,
      operationKey,
      canonicalArguments(input, remote),
    );
    if (claim.kind === 'conflict') {
      return {
        ok: false,
        error: toolError(
          'idempotency_conflict',
          'This idempotency key was used for a different chat operation.',
        ),
      };
    }
    if (claim.kind === 'replay') {
      const output = storedResult(claim.result);
      return output === null
        ? {
            ok: false,
            error: connectedChatWriteUnknownError(
              context,
              OPERATION,
              operationKey,
            ),
          }
        : { ok: true, output, text: SUCCESS_TEXT };
    }
    if (claim.kind === 'in_progress') {
      return {
        ok: false,
        error: connectedChatWriteInProgressError(
          context,
          OPERATION,
          operationKey,
          input.taskId,
        ),
      };
    }
    claimToken = claim.claimToken;
    const currentPlan = await readConnectedChatWriteCommandPlan(
      context,
      OPERATION,
      operationKey,
      claimToken,
    );
    if (currentPlan.kind === 'invalid') {
      return await releasePending(
        context,
        operationKey,
        claimToken,
        connectedChatWriteUnknownError(context, OPERATION, operationKey),
      );
    }
    let resumedSend: ConnectedWriteStep | null = null;
    const savedSendEnvelope =
      currentPlan.kind === 'saved'
        ? currentPlan.plan.envelopes.send_message
        : undefined;
    let savedPrepared: PreparedSend | null = null;
    let savedSetterEnvelopes: ConnectedChatWriteCommandEnvelope[] = [];
    if (currentPlan.kind === 'saved') {
      const savedSetters = savedWorktreeSettingEnvelopes(
        input,
        currentPlan.plan,
      );
      if (savedSetters === null) {
        return await releasePending(
          context,
          operationKey,
          claimToken,
          connectedChatWriteIdempotencyConflict(),
        );
      }
      savedSetterEnvelopes = savedSetters;
      if (savedSendEnvelope !== undefined) {
        const savedSend = prepareSavedSend(
          input,
          context,
          savedSendEnvelope,
          savedSetterEnvelopes.length > 0,
        );
        if (
          !savedSend.ok ||
          !verifyConnectedCommandEnvelope(savedSendEnvelope.snapshot, {
            type: savedSend.send.type,
            target: savedSend.send.target,
            payload: savedSend.send.payload,
          })
        ) {
          return await releasePending(
            context,
            operationKey,
            claimToken,
            connectedChatWriteIdempotencyConflict(),
          );
        }
        savedPrepared = savedSend.send;
      }
      if (savedSetterEnvelopes.length > 0) {
        const savedPlan = await commandPlanForSteps(
          context,
          operationKey,
          claimToken,
          savedSetterEnvelopes,
        );
        if (!savedPlan.ok) {
          return await releasePending(
            context,
            operationKey,
            claimToken,
            savedPlan.conflict
              ? connectedChatWriteIdempotencyConflict()
              : connectedChatWriteUnknownError(
                  context,
                  OPERATION,
                  operationKey,
                ),
          );
        }
        const setters = await applyWorktreeSettingEnvelopes(
          input,
          context,
          remote,
          operationKey,
          claimToken,
          savedPlan.envelopes,
        );
        if (!setters.ok) {
          return await releasePending(
            context,
            operationKey,
            claimToken,
            setters.error,
          );
        }
      }
    }
    if (savedPrepared !== null) {
      // Resume the bound command before requiring the chat to remain visible.
      // The runner still owns missing-row and delivery-aware retry safety.
      resumedSend = await connectedChatWriteStep(context, remote, {
        operation: OPERATION,
        operationKey,
        claimToken,
        stepKey: 'send_message',
        ...wireSend(remote, savedPrepared, savedSendEnvelope?.derived ?? {}),
        deadline: new Date(Date.now() + 25_000),
      });
      if (resumedSend.kind === 'pending') {
        return await releasePending(
          context,
          operationKey,
          claimToken,
          resumedSend.outcomeUnknown
            ? connectedChatWriteUnknownError(context, OPERATION, operationKey)
            : connectedChatWriteInProgressError(
                context,
                OPERATION,
                operationKey,
                input.taskId,
              ),
        );
      }
      if (
        resumedSend.kind !== 'completed' ||
        (isRecord(resumedSend.response) && resumedSend.response.ok === false)
      ) {
        return await releasePending(
          context,
          operationKey,
          claimToken,
          toolError(
            'failed_precondition',
            'The host could not accept the chat message.',
          ),
        );
      }
      const parsed = readChatSendReceipt(resumedSend.response, {
        commandId: resumedSend.commandId,
        payload: savedPrepared.payload,
      });
      if (parsed === null) {
        return await releasePending(
          context,
          operationKey,
          claimToken,
          connectedChatWriteUnknownError(context, OPERATION, operationKey),
        );
      }
      const delivery = sendDelivery(parsed.result);
      const localMessageId = sendMessageLocalId(
        parsed,
        savedPrepared.userMessageId,
      );
      if (delivery === null || localMessageId === null) {
        return await releasePending(
          context,
          operationKey,
          claimToken,
          connectedChatWriteUnknownError(context, OPERATION, operationKey),
        );
      }
      if (delivery === 'queued' && currentPlan.kind === 'saved') {
        const retained = await resumeSavedQueueControl(
          input,
          context,
          remote,
          claimToken,
          currentPlan.plan,
          savedPrepared,
          localMessageId,
        );
        if (retained !== null) return retained;
      }
      if (delivery === 'accepted' && currentPlan.kind === 'saved') {
        const localChatId = nonEmptyString(savedPrepared.derived.localChatId);
        if (localChatId === null) {
          return await releasePending(
            context,
            operationKey,
            claimToken,
            connectedChatWriteIdempotencyConflict(),
          );
        }
        const messageId = await mintConnectedChatEntityId(
          context,
          remote,
          {
            local: {
              kind:
                savedPrepared.type === 'portal.chat.send'
                  ? 'worktree'
                  : 'standalone',
              localWorkspaceId: nonEmptyString(
                savedPrepared.derived.localWorkspaceId,
              ),
              localWorktreeId: nonEmptyString(
                savedPrepared.derived.localWorktreeId,
              ),
              localChatId,
            },
          },
          'MESSAGE',
          localMessageId,
        );
        return messageId === null
          ? await releasePending(
              context,
              operationKey,
              claimToken,
              connectedChatWriteUnknownError(context, OPERATION, operationKey),
            )
          : await complete(
              input,
              context,
              currentPlan.plan.projectId,
              operationKey,
              claimToken,
              'started',
              messageId,
            );
      }
    }
    let preflightTarget = cachedPreflightTarget;
    let preflightSend: PreparedSend | null = null;
    let preflightSelections: RemoteControlChatTabPluginSelections | undefined;
    if (claim.kind === 'new') {
      const preflight =
        preflightTarget === null
          ? await resolveConnectedChatWriteTarget(context, remote, input)
          : { ok: true as const, target: preflightTarget };
      if (!preflight.ok) {
        const abandoned = await abandon(context, operationKey, claimToken);
        return abandoned
          ? preflight
          : {
              ok: false,
              error: connectedChatWriteUnknownError(
                context,
                OPERATION,
                operationKey,
              ),
            };
      }
      const providerRefusal = await worktreeProviderRefusal(
        input,
        context,
        remote,
        preflight.target,
      );
      if (providerRefusal !== null) {
        const abandoned = await abandon(context, operationKey, claimToken);
        return abandoned
          ? { ok: false, error: providerRefusal }
          : {
              ok: false,
              error: connectedChatWriteUnknownError(
                context,
                OPERATION,
                operationKey,
              ),
            };
      }
      const settingsRefusal = validateSettings(
        input,
        preflight.target.loaded.local.kind === 'standalone'
          ? 'work_entry'
          : 'worktree',
      );
      if (settingsRefusal !== null) {
        const abandoned = await abandon(context, operationKey, claimToken);
        return abandoned
          ? { ok: false, error: settingsRefusal }
          : {
              ok: false,
              error: connectedChatWriteUnknownError(
                context,
                OPERATION,
                operationKey,
              ),
            };
      }
      let requestedProviderType = cachedPluginProviderType;
      if (
        requestedProviderType === undefined &&
        input.settings?.model !== undefined &&
        (input.settings.plugins?.length ?? 0) > 0
      ) {
        const provider = await requestedPluginProvider(
          input,
          context,
          remote,
          preflight.target,
        );
        if (!provider.ok) {
          const abandoned = await abandon(context, operationKey, claimToken);
          return abandoned
            ? provider
            : {
                ok: false,
                error: connectedChatWriteUnknownError(
                  context,
                  OPERATION,
                  operationKey,
                ),
              };
        }
        requestedProviderType = provider.providerType;
      }
      const plugins = await pluginSelectionsForSend(
        input,
        context,
        remote,
        preflight.target,
        requestedProviderType,
      );
      if (!plugins.ok) {
        const abandoned = await abandon(context, operationKey, claimToken);
        return abandoned
          ? plugins
          : {
              ok: false,
              error: connectedChatWriteUnknownError(
                context,
                OPERATION,
                operationKey,
              ),
            };
      }
      const splitWorktreeSettings =
        preflight.target.loaded.local.kind === 'worktree' &&
        (input.settings?.model !== undefined ||
          input.settings?.plugins !== undefined);
      const preparedResult = prepareSend(
        input,
        context,
        preflight.target.loaded.local,
        plugins.selections,
        undefined,
        splitWorktreeSettings,
      );
      if (!preparedResult.ok) {
        const abandoned = await abandon(context, operationKey, claimToken);
        return abandoned
          ? preparedResult
          : {
              ok: false,
              error: connectedChatWriteUnknownError(
                context,
                OPERATION,
                operationKey,
              ),
            };
      }
      preflightTarget = preflight.target;
      preflightSend = preparedResult.send;
      preflightSelections = plugins.selections;
    }
    if (preflightTarget !== null) {
      target = preflightTarget;
    } else {
      const resolved = await resolveConnectedChatWriteTarget(
        context,
        remote,
        input,
      );
      if (!resolved.ok) {
        if (claim.kind === 'new') {
          const abandoned = await abandon(context, operationKey, claimToken);
          return abandoned
            ? resolved
            : {
                ok: false,
                error: connectedChatWriteUnknownError(
                  context,
                  OPERATION,
                  operationKey,
                ),
              };
        }
        return await releasePending(
          context,
          operationKey,
          claimToken,
          connectedChatWriteUnknownError(context, OPERATION, operationKey),
        );
      }
      target = resolved.target;
    }

    if (
      currentPlan.kind === 'saved' &&
      currentPlan.plan.projectId !== target.loaded.task.projectId
    ) {
      return await releasePending(
        context,
        operationKey,
        claimToken,
        connectedChatWriteUnknownError(context, OPERATION, operationKey),
      );
    }
    if (claim.kind === 'resume' && currentPlan.kind === 'missing') {
      const providerRefusal = await worktreeProviderRefusal(
        input,
        context,
        remote,
        target,
      );
      if (providerRefusal !== null) {
        return await releasePending(
          context,
          operationKey,
          claimToken,
          providerRefusal,
        );
      }
      const settingsRefusal = validateSettings(
        input,
        target.loaded.local.kind === 'standalone' ? 'work_entry' : 'worktree',
      );
      if (settingsRefusal !== null) {
        return await releasePending(
          context,
          operationKey,
          claimToken,
          settingsRefusal,
        );
      }
    }
    let pluginSelections = preflightSelections;
    if (
      savedSendEnvelope === undefined &&
      preflightTarget === null &&
      savedSetterEnvelopes.length === 0
    ) {
      const plugins = await pluginSelectionsForSend(
        input,
        context,
        remote,
        target,
      );
      if (!plugins.ok) {
        if (claim.kind === 'new') {
          const abandoned = await abandon(context, operationKey, claimToken);
          return abandoned
            ? plugins
            : {
                ok: false,
                error: connectedChatWriteUnknownError(
                  context,
                  OPERATION,
                  operationKey,
                ),
              };
        }
        return await releasePending(
          context,
          operationKey,
          claimToken,
          connectedChatWriteUnknownError(context, OPERATION, operationKey),
        );
      }
      pluginSelections = plugins.selections;
    }
    const splitWorktreeSettings =
      savedSetterEnvelopes.length > 0 ||
      (currentPlan.kind === 'missing' &&
        target.loaded.local.kind === 'worktree' &&
        (input.settings?.model !== undefined ||
          input.settings?.plugins !== undefined));
    const preparedResult =
      savedSendEnvelope === undefined
        ? preflightSend === null
          ? prepareSend(
              input,
              context,
              target.loaded.local,
              pluginSelections,
              undefined,
              splitWorktreeSettings,
            )
          : ({ ok: true, send: preflightSend } satisfies {
              ok: true;
              send: PreparedSend;
            })
        : prepareSend(
            input,
            context,
            target.loaded.local,
            undefined,
            savedSendEnvelope,
            splitWorktreeSettings,
          );
    if (!preparedResult.ok) {
      if (
        savedSendEnvelope !== undefined &&
        preparedResult.error.code === 'idempotency_conflict'
      ) {
        return await releasePending(
          context,
          operationKey,
          claimToken,
          preparedResult.error,
        );
      }
      if (claim.kind === 'new') {
        const abandoned = await abandon(context, operationKey, claimToken);
        return abandoned
          ? preparedResult
          : {
              ok: false,
              error: connectedChatWriteUnknownError(
                context,
                OPERATION,
                operationKey,
              ),
            };
      }
      return await releasePending(
        context,
        operationKey,
        claimToken,
        connectedChatWriteUnknownError(context, OPERATION, operationKey),
      );
    }
    prepared = preparedResult.send;
    const directAddress =
      prepared.type === 'portal.standalone_chat.send'
        ? connectedChatAddress(target.loaded)
        : null;
    if (directAddress !== null) {
      // Saved with the plan so a resumed send can address it directly.
      prepared = {
        ...prepared,
        derived: {
          ...prepared.derived,
          directWorkEntryId: directAddress.payload.worktreeId,
        },
      };
    }
    const sendEnvelope: ConnectedChatWriteCommandEnvelope = {
      projectId: target.loaded.task.projectId,
      stepKey: 'send_message',
      type: prepared.type,
      target: prepared.target,
      payload: prepared.payload,
      derived: prepared.derived,
    };
    const newSetterEnvelopes =
      savedSendEnvelope === undefined &&
      currentPlan.kind === 'missing' &&
      target.loaded.local.kind === 'worktree'
        ? worktreeSettingEnvelopes(input, target, pluginSelections)
        : [];
    if (newSetterEnvelopes === null) {
      return await releasePending(
        context,
        operationKey,
        claimToken,
        connectedChatWriteUnknownError(context, OPERATION, operationKey),
      );
    }
    const stepPlan = await commandPlanForSteps(
      context,
      operationKey,
      claimToken,
      [...newSetterEnvelopes, sendEnvelope],
    );
    if (!stepPlan.ok) {
      return await releasePending(
        context,
        operationKey,
        claimToken,
        stepPlan.conflict
          ? connectedChatWriteIdempotencyConflict()
          : connectedChatWriteUnknownError(context, OPERATION, operationKey),
      );
    }
    if (newSetterEnvelopes.length > 0) {
      const setters = await applyWorktreeSettingEnvelopes(
        input,
        context,
        remote,
        operationKey,
        claimToken,
        stepPlan.envelopes.slice(0, newSetterEnvelopes.length),
      );
      if (!setters.ok) {
        return await releasePending(
          context,
          operationKey,
          claimToken,
          setters.error,
        );
      }
    }
    const deadline = new Date(Date.now() + 25_000);
    const sendStepEnvelope =
      stepPlan.envelopes[newSetterEnvelopes.length] ?? sendEnvelope;
    const send =
      resumedSend ??
      (await connectedChatWriteStep(context, target.remote, {
        operation: OPERATION,
        operationKey,
        claimToken,
        stepKey: sendStepEnvelope.stepKey,
        ...wireSend(
          target.remote,
          sendStepEnvelope,
          sendStepEnvelope.derived ?? {},
        ),
        deadline,
      }));
    if (send.kind === 'pending') {
      return await releasePending(
        context,
        operationKey,
        claimToken,
        send.outcomeUnknown
          ? connectedChatWriteUnknownError(context, OPERATION, operationKey)
          : connectedChatWriteInProgressError(
              context,
              OPERATION,
              operationKey,
              input.taskId,
            ),
      );
    }
    if (send.kind === 'undelivered') {
      const released = await abandon(context, operationKey, claimToken);
      return {
        ok: false,
        error: released
          ? toolError('unavailable', 'The chat message was not delivered.', {
              keyedMutation: true,
            })
          : connectedChatWriteUnknownError(context, OPERATION, operationKey),
      };
    }
    if (
      send.kind === 'failed' ||
      (isRecord(send.response) && send.response.ok === false)
    ) {
      // Keep the pending receipt and its failed command progress. A retry must
      // reconcile this same command and replay the failure, never send again.
      return await releasePending(
        context,
        operationKey,
        claimToken,
        toolError(
          'failed_precondition',
          'The host could not accept the chat message.',
        ),
      );
    }
    const parsedSend = readChatSendReceipt(send.response, {
      commandId: send.commandId,
      payload: prepared.payload,
    });
    if (parsedSend === null) {
      return await releasePending(
        context,
        operationKey,
        claimToken,
        connectedChatWriteUnknownError(context, OPERATION, operationKey),
      );
    }
    const hostDelivery = sendDelivery(parsedSend.result);
    const localMessageId = sendMessageLocalId(
      parsedSend,
      prepared.userMessageId,
    );
    if (hostDelivery === null || localMessageId === null) {
      return await releasePending(
        context,
        operationKey,
        claimToken,
        connectedChatWriteUnknownError(context, OPERATION, operationKey),
      );
    }
    const messageId = await mintConnectedChatEntityId(
      context,
      target.remote,
      target.loaded,
      'MESSAGE',
      localMessageId,
    );
    if (messageId === null) {
      return await releasePending(
        context,
        operationKey,
        claimToken,
        connectedChatWriteUnknownError(context, OPERATION, operationKey),
      );
    }
    if (hostDelivery === 'accepted') {
      return await complete(
        input,
        context,
        target.loaded.task.projectId,
        operationKey,
        claimToken,
        'started',
        messageId,
      );
    }

    const steering = input.delivery === 'steer';
    const delivery = steering ? 'steered' : 'interrupting';
    const stepKey = steering ? 'steer_message' : 'interrupt_message';
    const savedControlEnvelope =
      currentPlan.kind === 'saved'
        ? currentPlan.plan.envelopes[stepKey]
        : undefined;
    let localQueueId: string | null = null;
    let queuedMessageId: string | null = null;
    let proposedControlEnvelope: ConnectedChatWriteCommandEnvelope | null =
      null;
    if (savedControlEnvelope !== undefined) {
      const savedDerived = savedControlEnvelope.derived;
      const localWorkspaceId = nonEmptyString(savedDerived.localWorkspaceId);
      const localWorktreeId = nonEmptyString(savedDerived.localWorktreeId);
      const localChatId = nonEmptyString(savedDerived.localChatId);
      localQueueId = nonEmptyString(savedDerived.localQueueId);
      if (
        localWorkspaceId === null ||
        localWorktreeId === null ||
        localChatId === null ||
        localQueueId === null
      ) {
        return await releasePending(
          context,
          operationKey,
          claimToken,
          connectedChatWriteIdempotencyConflict(),
        );
      }
      proposedControlEnvelope = {
        projectId: target.loaded.task.projectId,
        stepKey,
        type: steering ? 'portal.chat.queue.steer' : 'portal.chat.queue.force',
        target: savedControlEnvelope.snapshot.target,
        payload: {
          projectId: localWorkspaceId,
          worktreeId: localWorktreeId,
          chatId: localChatId,
          entryId: localQueueId,
        },
        derived: {
          localWorkspaceId,
          localWorktreeId,
          localChatId,
          localQueueId,
        },
      };
      queuedMessageId = await mintConnectedChatEntityId(
        context,
        target.remote,
        target.loaded,
        'MESSAGE',
        localQueueId,
      );
    } else {
      const refreshed = await refreshConnectedChatWriteTarget(
        context,
        target,
        input.chatId,
        deadline,
      );
      if (!refreshed.ok) {
        return await releasePending(
          context,
          operationKey,
          claimToken,
          connectedChatWriteInProgressError(
            context,
            OPERATION,
            operationKey,
            input.taskId,
          ),
        );
      }
      const queueRow = connectedQueueRowBySupersededMessage(
        refreshed.value,
        localMessageId,
      );
      localQueueId = queueRow === null ? null : nonEmptyString(queueRow.id);
      if (localQueueId === null) {
        if (sentMessageIsPresent(refreshed.value, localMessageId)) {
          return await complete(
            input,
            context,
            target.loaded.task.projectId,
            operationKey,
            claimToken,
            'started',
            messageId,
          );
        }
        return await releasePending(
          context,
          operationKey,
          claimToken,
          connectedChatWriteInProgressError(
            context,
            OPERATION,
            operationKey,
            input.taskId,
          ),
        );
      }
      queuedMessageId = await mintConnectedChatEntityId(
        context,
        target.remote,
        refreshed.value,
        'MESSAGE',
        localQueueId,
      );
      if (input.delivery === 'queue') {
        return queuedMessageId === null
          ? await releasePending(
              context,
              operationKey,
              claimToken,
              connectedChatWriteUnknownError(context, OPERATION, operationKey),
            )
          : await complete(
              input,
              context,
              target.loaded.task.projectId,
              operationKey,
              claimToken,
              'queued',
              messageId,
              queuedMessageId,
            );
      }
      const address = connectedChatAddress(refreshed.value);
      if (address === null) {
        return await releasePending(
          context,
          operationKey,
          claimToken,
          connectedChatWriteUnknownError(context, OPERATION, operationKey),
        );
      }
      proposedControlEnvelope = {
        projectId: target.loaded.task.projectId,
        stepKey,
        type: steering ? 'portal.chat.queue.steer' : 'portal.chat.queue.force',
        target: address.target,
        payload: { ...address.payload, entryId: localQueueId },
        derived: {
          localWorkspaceId: address.payload.projectId,
          localWorktreeId: address.payload.worktreeId,
          localChatId: address.payload.chatId,
          localQueueId,
        },
      };
    }
    if (queuedMessageId === null) {
      return await releasePending(
        context,
        operationKey,
        claimToken,
        connectedChatWriteUnknownError(context, OPERATION, operationKey),
      );
    }
    if (proposedControlEnvelope === null) {
      return await releasePending(
        context,
        operationKey,
        claimToken,
        connectedChatWriteUnknownError(context, OPERATION, operationKey),
      );
    }
    const controlPlan = await commandPlanForStep(
      context,
      operationKey,
      claimToken,
      proposedControlEnvelope,
    );
    if (!controlPlan.ok) {
      return await releasePending(
        context,
        operationKey,
        claimToken,
        controlPlan.conflict
          ? connectedChatWriteIdempotencyConflict()
          : connectedChatWriteUnknownError(context, OPERATION, operationKey),
      );
    }
    const control = await connectedChatWriteStep(context, target.remote, {
      operation: OPERATION,
      operationKey,
      claimToken,
      stepKey: controlPlan.envelope.stepKey,
      type: controlPlan.envelope.type,
      target: controlPlan.envelope.target,
      payload: controlPlan.envelope.payload,
      deadline,
    });
    if (control.kind === 'pending') {
      return await releasePending(
        context,
        operationKey,
        claimToken,
        control.outcomeUnknown
          ? connectedChatWriteUnknownError(context, OPERATION, operationKey)
          : connectedChatWriteInProgressError(
              context,
              OPERATION,
              operationKey,
              input.taskId,
            ),
      );
    }
    if (control.kind === 'failed' && steering) {
      const refusal = connectedChatRefusal(control.response);
      if (refusal !== undefined) {
        return await complete(
          input,
          context,
          target.loaded.task.projectId,
          operationKey,
          claimToken,
          'queued',
          messageId,
          queuedMessageId,
          refusal,
        );
      }
    }
    if (
      control.kind !== 'completed' ||
      (isRecord(control.response) && control.response.ok === false)
    ) {
      return await releasePending(
        context,
        operationKey,
        claimToken,
        toolError(
          'failed_precondition',
          steering
            ? 'The queued chat message could not be steered.'
            : 'The queued chat message could not interrupt the active turn.',
        ),
      );
    }
    return await complete(
      input,
      context,
      target.loaded.task.projectId,
      operationKey,
      claimToken,
      delivery,
      messageId,
      queuedMessageId,
    );
  } catch {
    return claimToken === null
      ? {
          ok: false,
          error: toolError(
            'unavailable',
            'The chat message could not be sent.',
            { keyedMutation: true },
          ),
        }
      : releasePending(
          context,
          operationKey,
          claimToken,
          connectedChatWriteUnknownError(context, OPERATION, operationKey),
        );
  }
}

export const connectedTaskChatSendRoute: ConnectedHostRoute<
  HostTaskChatSendInput,
  HostTaskChatSendResult
> = {
  connected: run,
  connectedPrepare: prepare,
  connectedReconcile: reconcile,
  connectedAuthorizeCollection: authorizeConnectedChatCollection,
};
