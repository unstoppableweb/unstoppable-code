import { MODEL_LIBRARY_REMOTE_CONTROL_CAPABILITY } from '@canopy/protocol/models';
import {
  REMOTE_CONTROL_CAPABILITY_CHAT_CREATE_TAB_SETTINGS,
  type RemoteControlChatAgentProviderType,
  type RemoteControlChatTabPluginSelections,
} from '@canopy/protocol/remote-control/shell';
import { taskChatCreateResultSchema } from '@canopy/protocol/portable-tasks';
import type { AgentTask } from '@/lib/mcp-server/remotes/reads';
import { readChatSendReceipt } from '@/lib/remote-control/chat-send-receipt';
import { recordRemoteTaskOrigin } from '../../remotes/task-origins';
import { mintRemoteEntityIds } from '../../remotes/entity-identities';
import {
  abandonCloudWriteReceipt,
  claimCloudWriteReceipt,
  cloudWriteArgumentsHash,
  completeCloudWriteReceipt,
  deterministicCloudWriteId,
} from '../../cloud-write-receipts';
import { prisma } from '@/lib/prisma';
import { admitRemoteTask } from '../../limits/connection-limits';
import { safeDisplayName } from '../../display-name';
import type { ResolvedRemote } from '../../remotes/types';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ConnectedHostRoute } from '../../host-tool';
import {
  type HostTaskChatCreateInput,
  type HostTaskChatCreateResult,
} from '../../host-wire/task-chat';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
  type ToolError,
} from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import { connectedReceipt } from './connected-receipt';
import { authorizeConnectedTaskCollection } from './collection-authorization';
import { connectedOrganizationError } from './connected-organization';
import { chatParentNamespace, loadConnectedTask } from './projection';
import {
  CONNECTED_WRITE_DEADLINE_MS,
  sendDelivery,
  isRecord,
  readString,
  releasePendingClaim,
  remoteStepFailure,
  runConnectedWriteCommandStep,
  unsupportedSettings,
  withChatId,
} from './create-support';
import {
  authorizeRemoteProjectWrite,
  releaseRemoteWriteClaim,
  resolveActiveRemoteForWrite,
  type RemoteWriteCommandResult,
} from './remote-write';
import {
  connectedChatCreateSettingsRefusal,
  connectedChatSettingsToSend,
  connectedProviderType,
} from './chat-settings';
import {
  connectedWorktreeModelProviderRefusal,
  connectedRequestedModelPluginProvider,
} from './worktree-model-provider';
import { resolveConnectedChatPluginSelections } from './chat-update-support';
import { ConnectedCommandEnvelopeConflictError } from './create-support';
import {
  readConnectedChatWriteCommandPlan,
  readConnectedChatWritePluginSelections,
  writeConnectedChatWriteCommandPlan,
} from './chat-write-support';
import type {
  ConnectedChatWriteCommandEnvelope,
  ConnectedChatWriteCommandPlan,
} from './chat-write-support';
import { remoteAgentReads } from './target';

const OPERATION = 'task_chat_create';
const CHAT_ERROR_MESSAGE =
  'The chat was created, but its first message could not be delivered.';

type StoredChatCreateFailure = {
  kind: 'connected_task_chat_create_failure';
  taskId: string;
};

type TaskKind = 'worktree' | 'work_entry';
type LocalChat = Pick<
  AgentTask,
  'kind' | 'localWorkspaceId' | 'localWorktreeId' | 'localChatId'
>;
type LoadedTask = Extract<
  Awaited<ReturnType<typeof loadConnectedTask>>,
  { ok: true }
>['value'];

type Target = {
  remote: ResolvedRemote;
  loaded: LoadedTask;
  kind: TaskKind;
  pluginProviderType?: RemoteControlChatAgentProviderType;
};

type ChatCreateBindings = {
  kind: TaskKind;
  localWorkspaceId: string;
  localTaskId: string;
  localChatId: string;
  userMessageId: string;
  pluginSelections?: RemoteControlChatTabPluginSelections;
};

type TargetResult =
  | { ok: true; value: Target }
  | { ok: false; error: ToolError };

function receiptId(
  context: ServerAuthorizedToolContext,
  operationKey: string,
): string {
  return deterministicCloudWriteId(context, {
    toolName: OPERATION,
    operationKey,
    purpose: 'receipt',
  });
}

function hostInProgress(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  taskId: string,
): ToolError {
  const error = toolError(
    'host_in_progress',
    'The host is still creating this chat. Retry with the same idempotency key to get its ID.',
    { keyedMutation: true, details: { task_id: taskId } },
  );
  error.receiptId = receiptId(context, operationKey);
  return error;
}

function outcomeUnknown(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  taskId?: string,
): ToolError {
  const error = toolError(
    'host_outcome_unknown',
    'The host may have accepted this request. Retry with the same idempotency key.',
    {
      keyedMutation: true,
      ...(taskId === undefined ? {} : { details: { task_id: taskId } }),
    },
  );
  error.receiptId = receiptId(context, operationKey);
  return error;
}

function idempotencyConflict(): ToolError {
  return toolError(
    'idempotency_conflict',
    'This idempotency key was used for a different chat request.',
  );
}

function argumentsFor(
  input: HostTaskChatCreateInput,
  remote: ResolvedRemote,
): unknown {
  return {
    remoteId: remote.remoteId,
    taskId: input.taskId,
    prompt: input.prompt ?? null,
    settings: input.settings ?? null,
  };
}

async function resolveTarget(
  input: HostTaskChatCreateInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  validateProvider: boolean,
): Promise<TargetResult> {
  if (unsupportedSettings(input.settings)) {
    return {
      ok: false,
      error: toolError(
        'capability_missing',
        'Direct chat creation supports model, plan mode and plugin settings only.',
      ),
    };
  }
  const organizationError = connectedOrganizationError(input);
  if (organizationError !== null) {
    return { ok: false, error: organizationError };
  }
  const active = resolveActiveRemoteForWrite(remote);
  if (!active.ok) return active;
  const loaded = await loadConnectedTask(
    context,
    active.remote,
    remoteAgentReads(active.remote),
    input.taskId,
    false,
  );
  if (!loaded.ok) return loaded;
  const kind: TaskKind = loaded.value.identity.kind;

  if (input.prompt !== undefined && input.prompt.trim().length === 0) {
    return {
      ok: false,
      error: toolError(
        'invalid_argument',
        'A chat instruction cannot be blank.',
      ),
    };
  }
  let pluginProviderType: RemoteControlChatAgentProviderType | undefined;
  const hasPluginProviderRequest =
    input.settings?.model !== undefined &&
    (input.settings.plugins?.length ?? 0) > 0;
  if (
    validateProvider &&
    kind === 'worktree' &&
    input.settings?.model !== undefined &&
    input.settings.providerType !== undefined
  ) {
    const providerRefusal = await connectedWorktreeModelProviderRefusal(
      input.settings,
      { host: input.host, projectId: loaded.value.task.projectId },
      context,
      active.remote,
    );
    if (providerRefusal !== null) {
      return { ok: false, error: providerRefusal };
    }
  }
  const settingsRefusal = connectedChatCreateSettingsRefusal(
    input.settings,
    'worktree',
    input.prompt !== undefined,
  );
  if (settingsRefusal !== null) {
    return { ok: false, error: settingsRefusal };
  }
  if (validateProvider && hasPluginProviderRequest) {
    const provider = await connectedRequestedModelPluginProvider(
      input.settings,
      { host: input.host, projectId: loaded.value.task.projectId },
      context,
      active.remote,
      kind === 'worktree' ? input.settings?.providerType : undefined,
    );
    if (!provider.ok) return provider;
    pluginProviderType = provider.providerType;
  }
  if (
    input.settings?.model !== undefined &&
    !active.remote.capabilities.includes(
      MODEL_LIBRARY_REMOTE_CONTROL_CAPABILITY,
    )
  ) {
    return {
      ok: false,
      error: toolError(
        'capability_missing',
        'Selecting a model is not supported on this host.',
      ),
    };
  }
  if (
    kind !== 'work_entry' &&
    (input.settings?.model !== undefined ||
      input.settings?.providerType !== undefined ||
      input.settings?.plugins !== undefined) &&
    !active.remote.capabilities.includes(
      REMOTE_CONTROL_CAPABILITY_CHAT_CREATE_TAB_SETTINGS,
    )
  ) {
    return {
      ok: false,
      error: toolError(
        'capability_missing',
        'This host cannot apply the selected model to a new task chat.',
      ),
    };
  }
  if (!context.openFeatureGates.has('remote:control')) {
    return {
      ok: false,
      error: toolError(
        'capability_missing',
        'This host capability is not available.',
      ),
    };
  }
  const authorization = await authorizeRemoteProjectWrite(
    context,
    loaded.value.project,
  );
  if (!authorization.ok) return authorization;
  return {
    ok: true,
    value: {
      remote: active.remote,
      loaded: loaded.value,
      kind,
      ...(pluginProviderType === undefined ? {} : { pluginProviderType }),
    },
  };
}

async function resolvePluginSelections(
  input: HostTaskChatCreateInput,
  context: ServerAuthorizedToolContext,
  target: Target,
): Promise<
  | { ok: true; selections: RemoteControlChatTabPluginSelections | undefined }
  | { ok: false; error: ToolError }
> {
  const itemIds = input.settings?.plugins;
  if (itemIds === undefined) return { ok: true, selections: undefined };
  const provider = connectedProviderType(input.settings?.providerType);
  if (!provider.ok) return provider;
  let providerType = target.pluginProviderType;
  if (
    providerType === undefined &&
    input.settings?.model !== undefined &&
    itemIds.length > 0
  ) {
    const resolved = await connectedRequestedModelPluginProvider(
      input.settings,
      { host: input.host, projectId: target.loaded.task.projectId },
      context,
      target.remote,
      target.kind === 'worktree' ? input.settings.providerType : undefined,
    );
    if (!resolved.ok) return resolved;
    providerType = resolved.providerType;
  }
  if (providerType === undefined) providerType = provider.providerType;
  const resolved = await resolveConnectedChatPluginSelections(
    context,
    target.remote,
    target.loaded.local.localWorkspaceId,
    itemIds,
    providerType,
  );
  return resolved.ok ? { ok: true, selections: resolved.selections } : resolved;
}

function commandEnvelope(
  target: Target,
  stepKey: string,
  type: ConnectedChatWriteCommandEnvelope['type'],
  targetFields: Record<string, string>,
  payload: Record<string, unknown>,
): ConnectedChatWriteCommandEnvelope {
  return {
    projectId: target.loaded.task.projectId,
    stepKey,
    type,
    target: targetFields,
    payload,
  };
}

function readSavedBindings(
  input: HostTaskChatCreateInput,
  plan: ConnectedChatWriteCommandPlan,
): ChatCreateBindings | null {
  const kind = plan.metadata.kind;
  const localWorkspaceId = readString(plan.metadata, 'localWorkspaceId');
  const localTaskId = readString(plan.metadata, 'localTaskId');
  const localChatId = readString(plan.metadata, 'localChatId');
  const userMessageId = readString(plan.metadata, 'userMessageId');
  if (
    (kind !== 'worktree' && kind !== 'work_entry') ||
    localWorkspaceId === null ||
    localWorkspaceId.length === 0 ||
    localTaskId === null ||
    localTaskId.length === 0 ||
    localChatId === null ||
    localChatId.length === 0 ||
    userMessageId === null ||
    userMessageId.length === 0
  ) {
    return null;
  }
  const rawSelections = plan.metadata.pluginSelections;
  const pluginSelections =
    rawSelections === undefined
      ? undefined
      : (readConnectedChatWritePluginSelections(rawSelections) ?? undefined);
  if (
    (rawSelections !== undefined && pluginSelections === undefined) ||
    (input.settings?.plugins !== undefined && pluginSelections === undefined)
  ) {
    return null;
  }
  return {
    kind,
    localWorkspaceId,
    localTaskId,
    localChatId,
    userMessageId,
    ...(pluginSelections === undefined ? {} : { pluginSelections }),
  };
}

function metadataForBindings(bindings: ChatCreateBindings) {
  return {
    route: OPERATION,
    kind: bindings.kind,
    localWorkspaceId: bindings.localWorkspaceId,
    localTaskId: bindings.localTaskId,
    localChatId: bindings.localChatId,
    userMessageId: bindings.userMessageId,
    ...(bindings.pluginSelections === undefined
      ? {}
      : { pluginSelections: bindings.pluginSelections }),
  };
}

function commandEnvelopes(
  input: HostTaskChatCreateInput,
  target: Target,
  bindings: ChatCreateBindings,
):
  | { ok: true; envelopes: ConnectedChatWriteCommandEnvelope[] }
  | {
      ok: false;
      error: ToolError;
    } {
  const {
    localWorkspaceId,
    localTaskId,
    localChatId,
    userMessageId,
    pluginSelections,
  } = bindings;
  const envelopes: ConnectedChatWriteCommandEnvelope[] = [];
  const targetFields = {
    workspaceLocalId: localWorkspaceId,
    worktreeLocalId: localTaskId,
    chatLocalId: localChatId,
  };
  const createPayload: Record<string, unknown> = {
    projectId: localWorkspaceId,
    worktreeId: localTaskId,
    chatId: localChatId,
  };
  if (input.settings?.planMode !== undefined) {
    createPayload.planMode = input.settings.planMode;
  }
  if (input.settings?.model !== undefined) {
    createPayload.model = input.settings.model;
  }
  if (input.settings?.plugins !== undefined) {
    if (pluginSelections === undefined) {
      return {
        ok: false,
        error: toolError(
          'capability_missing',
          'The requested plugin selections could not be resolved for this host.',
        ),
      };
    }
    createPayload.pluginSelections = pluginSelections;
  }
  envelopes.push(
    commandEnvelope(
      target,
      'chat-create',
      'portal.chat.create_tab',
      targetFields,
      createPayload,
    ),
  );
  if (input.prompt !== undefined) {
    const translated = connectedChatSettingsToSend(
      input.settings,
      pluginSelections,
    );
    if (!translated.ok) return translated;
    // The plugins already went on the new chat with `chat.create_tab`; the
    // direct send carries no plugin field.
    const sendSettings = { ...translated.value };
    delete sendSettings.pluginSelections;
    envelopes.push(
      commandEnvelope(
        target,
        'chat-first-message',
        'portal.chat.send',
        targetFields,
        {
          projectId: localWorkspaceId,
          worktreeId: localTaskId,
          chatId: localChatId,
          userMessageId,
          text: input.prompt,
          ...sendSettings,
        },
      ),
    );
  } else {
    if (input.settings?.thinkingLevel !== undefined) {
      envelopes.push(
        commandEnvelope(
          target,
          'chat-set-thinking-level',
          'portal.chat.set_thinking_level',
          targetFields,
          {
            projectId: localWorkspaceId,
            worktreeId: localTaskId,
            chatId: localChatId,
            thinkingLevel: input.settings.thinkingLevel,
          },
        ),
      );
    }
    if (input.settings?.speed !== undefined) {
      envelopes.push(
        commandEnvelope(
          target,
          'chat-set-fast-mode',
          'portal.chat.set_fast_mode',
          targetFields,
          {
            projectId: localWorkspaceId,
            worktreeId: localTaskId,
            chatId: localChatId,
            fastMode: input.settings.speed === 'fast',
          },
        ),
      );
    }
  }
  return { ok: true, envelopes };
}

function expectedCommandStepKeys(input: HostTaskChatCreateInput): string[] {
  const keys = ['chat-create'];
  if (input.prompt !== undefined) {
    keys.push('chat-first-message');
  } else {
    if (input.settings?.thinkingLevel !== undefined) {
      keys.push('chat-set-thinking-level');
    }
    if (input.settings?.speed !== undefined) keys.push('chat-set-fast-mode');
  }
  return keys;
}

async function runPlannedStep(
  context: ServerAuthorizedToolContext,
  target: Target,
  operationKey: string,
  claimToken: string,
  envelope: ConnectedChatWriteCommandEnvelope,
  deadline: Date,
): Promise<RemoteWriteCommandResult> {
  return runConnectedWriteCommandStep(context, target.remote, {
    toolName: OPERATION,
    operationKey,
    claimToken,
    stepKey: envelope.stepKey,
    type: envelope.type,
    target: envelope.target,
    payload: envelope.payload,
    deadline,
  });
}

function localChatFor(target: Target, localChatId: string): LocalChat {
  const identity = target.loaded.identity;
  return {
    kind: target.kind === 'worktree' ? 'worktree' : 'standalone',
    localWorkspaceId: identity.localWorkspaceId,
    localWorktreeId: target.kind === 'worktree' ? identity.localTaskId : null,
    localChatId,
  };
}

async function externalChatId(
  context: ServerAuthorizedToolContext,
  target: Target,
  localChatId: string,
): Promise<string | null> {
  const chat = localChatFor(target, localChatId);
  const ids = await mintRemoteEntityIds(context, target.remote, {
    entityKind: 'TASK',
    parentNamespace: chatParentNamespace(chat),
    localIds: [localChatId],
  });
  return ids.get(localChatId) ?? null;
}

function createResult(
  input: HostTaskChatCreateInput,
  context: ServerAuthorizedToolContext,
  operationKey: string,
  target: Target,
  taskId: string,
  chatId: string,
  delivery: 'started' | 'queued' | undefined,
): HostTaskChatCreateResult {
  return taskChatCreateResultSchema.parse({
    host: input.host,
    taskId,
    chatId,
    ...(delivery === undefined ? {} : { delivery }),
    receipt: connectedReceipt(context, {
      operation: OPERATION,
      operationKey,
      projectId: target.loaded.task.projectId,
      taskId,
      chatId,
    }),
  });
}

function storedResult(
  value: unknown,
): ToolServiceOutcome<HostTaskChatCreateResult> {
  if (
    isRecord(value) &&
    value.kind === 'connected_task_chat_create_failure' &&
    typeof value.taskId === 'string' &&
    value.taskId.length > 0
  ) {
    return {
      ok: false,
      error: toolError('failed_precondition', CHAT_ERROR_MESSAGE, {
        details: { task_id: value.taskId },
      }),
    };
  }
  const parsed = taskChatCreateResultSchema.safeParse(value);
  return parsed.success
    ? {
        ok: true,
        output: parsed.data,
        text: `Created chat ${parsed.data.chatId} in task ${parsed.data.taskId}.`,
      }
    : {
        ok: false,
        error: toolError(
          'host_outcome_unknown',
          'The chat result could not be confirmed.',
        ),
      };
}

async function settleSuccess(
  input: HostTaskChatCreateInput,
  context: ServerAuthorizedToolContext,
  claimToken: string,
  target: Target,
  operationKey: string,
  chatId: string,
  delivery: 'started' | 'queued' | undefined,
): Promise<ToolServiceOutcome<HostTaskChatCreateResult>> {
  const result = createResult(
    input,
    context,
    operationKey,
    target,
    input.taskId,
    chatId,
    delivery,
  );
  const stored = await completeCloudWriteReceipt(context, {
    toolName: OPERATION,
    operationKey,
    claimToken,
    result,
  });
  return storedResult(stored);
}

async function settleFirstMessageFailure(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  claimToken: string,
  taskId: string,
): Promise<ToolServiceOutcome<HostTaskChatCreateResult>> {
  const failure: StoredChatCreateFailure = {
    kind: 'connected_task_chat_create_failure',
    taskId,
  };
  const stored = await completeCloudWriteReceipt(context, {
    toolName: OPERATION,
    operationKey,
    claimToken,
    result: failure,
  });
  return storedResult(stored);
}

async function failStep(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  claimToken: string,
  result: RemoteWriteCommandResult,
  taskId: string,
  chatId?: string,
): Promise<ToolServiceOutcome<HostTaskChatCreateResult>> {
  await releasePendingClaim(
    context,
    { toolName: OPERATION, operationKey, claimToken },
    result,
  );
  const error =
    result.kind === 'pending'
      ? remoteStepFailure(result, receiptId(context, operationKey), taskId)
      : result.kind === 'failed'
        ? remoteStepFailure(result, receiptId(context, operationKey), taskId)
        : outcomeUnknown(context, operationKey, taskId);
  return {
    ok: false,
    error: withChatId(error, chatId),
  };
}

async function run(
  input: HostTaskChatCreateInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<HostTaskChatCreateResult>> {
  const operationKey = input.idempotencyKey;
  const argumentsHash = cloudWriteArgumentsHash(argumentsFor(input, remote));
  let claim: Awaited<ReturnType<typeof claimCloudWriteReceipt>>;
  let preResolvedTarget: Target | null = null;
  try {
    const authorization = await authorizeConnectedTaskCollection(
      input,
      context,
      remote,
    );
    if (!authorization.ok) return authorization;
    if (
      input.settings?.model !== undefined &&
      (input.settings.plugins?.length ?? 0) > 0
    ) {
      const existing = await (
        context.db ?? prisma
      ).agentCloudWriteReceipt.findFirst({
        where: {
          agentConnectionId: context.connection.id,
          toolName: OPERATION,
          operationKey,
        },
        select: { argumentsHash: true, status: true, resultJson: true },
      });
      if (existing !== null && existing.argumentsHash !== argumentsHash) {
        return { ok: false, error: idempotencyConflict() };
      }
      if (existing === null) {
        const resolved = await resolveTarget(input, context, remote, true);
        if (!resolved.ok) return resolved;
        preResolvedTarget = resolved.value;
      }
    }
    claim = await claimCloudWriteReceipt(context, {
      toolName: OPERATION,
      operationKey,
      argumentsHash,
    });
  } catch {
    return {
      ok: false,
      error: outcomeUnknown(context, operationKey, input.taskId),
    };
  }
  if (claim.kind === 'conflict')
    return { ok: false, error: idempotencyConflict() };
  if (claim.kind === 'replay') return storedResult(claim.result);
  if (claim.kind === 'in_progress') {
    return {
      ok: false,
      error: hostInProgress(context, operationKey, input.taskId),
    };
  }

  const claimToken = claim.claimToken;
  const resolved =
    preResolvedTarget === null
      ? await resolveTarget(input, context, remote, claim.kind === 'new')
      : { ok: true as const, value: preResolvedTarget };
  if (!resolved.ok) {
    if (claim.kind === 'new') {
      try {
        await abandonCloudWriteReceipt(context, {
          toolName: OPERATION,
          operationKey,
          claimToken,
        });
        return resolved;
      } catch {
        return {
          ok: false,
          error: outcomeUnknown(context, operationKey, input.taskId),
        };
      }
    }
    try {
      await releaseRemoteWriteClaim(context, {
        toolName: OPERATION,
        operationKey,
        claimToken,
      });
    } catch {
      // Keep the receipt pending when the claim cannot be released.
    }
    return {
      ok: false,
      error: outcomeUnknown(context, operationKey, input.taskId),
    };
  }
  const target = resolved.value;
  const currentPlan = await readConnectedChatWriteCommandPlan(
    context,
    OPERATION,
    operationKey,
    claimToken,
  );
  if (currentPlan.kind === 'invalid') {
    await releaseRemoteWriteClaim(context, {
      toolName: OPERATION,
      operationKey,
      claimToken,
    });
    return {
      ok: false,
      error: outcomeUnknown(context, operationKey, input.taskId),
    };
  }
  const savedPlan = currentPlan.kind === 'saved' ? currentPlan.plan : undefined;
  let bindings: ChatCreateBindings;
  if (savedPlan !== undefined) {
    const savedBindings = readSavedBindings(input, savedPlan);
    if (savedBindings === null || savedBindings.kind !== target.kind) {
      await releaseRemoteWriteClaim(context, {
        toolName: OPERATION,
        operationKey,
        claimToken,
      });
      return { ok: false, error: idempotencyConflict() };
    }
    bindings = savedBindings;
  } else {
    const selections = await resolvePluginSelections(input, context, target);
    if (!selections.ok) {
      if (claim.kind === 'new') {
        await abandonCloudWriteReceipt(context, {
          toolName: OPERATION,
          operationKey,
          claimToken,
        });
        return selections;
      }
      await releaseRemoteWriteClaim(context, {
        toolName: OPERATION,
        operationKey,
        claimToken,
      });
      return {
        ok: false,
        error: outcomeUnknown(context, operationKey, input.taskId),
      };
    }
    const identity = target.loaded.identity;
    bindings = {
      kind: target.kind,
      localWorkspaceId: identity.localWorkspaceId,
      localTaskId: identity.localTaskId,
      localChatId: deterministicCloudWriteId(context, {
        toolName: OPERATION,
        operationKey,
        purpose: 'chat',
      }),
      userMessageId: deterministicCloudWriteId(context, {
        toolName: OPERATION,
        operationKey,
        purpose: 'user-message',
      }),
      ...(selections.selections === undefined
        ? {}
        : { pluginSelections: selections.selections }),
    };
  }
  const prepared = commandEnvelopes(input, target, bindings);
  if (!prepared.ok) {
    if (claim.kind === 'new') {
      await abandonCloudWriteReceipt(context, {
        toolName: OPERATION,
        operationKey,
        claimToken,
      });
      return { ok: false, error: prepared.error };
    }
    await releaseRemoteWriteClaim(context, {
      toolName: OPERATION,
      operationKey,
      claimToken,
    });
    return { ok: false, error: idempotencyConflict() };
  }
  let plan;
  try {
    plan = await writeConnectedChatWriteCommandPlan(
      context,
      OPERATION,
      operationKey,
      claimToken,
      {
        projectId: target.loaded.task.projectId,
        envelopes: prepared.envelopes,
        metadata: metadataForBindings(bindings),
      },
    );
  } catch (error) {
    await releaseRemoteWriteClaim(context, {
      toolName: OPERATION,
      operationKey,
      claimToken,
    });
    return {
      ok: false,
      error:
        error instanceof ConnectedCommandEnvelopeConflictError
          ? idempotencyConflict()
          : outcomeUnknown(context, operationKey, input.taskId),
    };
  }
  if (plan === null) {
    await releaseRemoteWriteClaim(context, {
      toolName: OPERATION,
      operationKey,
      claimToken,
    });
    return { ok: false, error: idempotencyConflict() };
  }
  const localChatId = bindings.localChatId;
  const expectedStepKeys = expectedCommandStepKeys(input);
  const savedStepKeys = Object.keys(plan.envelopes);
  if (
    plan.projectId !== target.loaded.task.projectId ||
    plan.metadata.route !== OPERATION ||
    plan.metadata.kind !== target.kind ||
    plan.metadata.localChatId !== localChatId ||
    expectedStepKeys.length !== savedStepKeys.length ||
    expectedStepKeys.some((stepKey) => plan.envelopes[stepKey] === undefined)
  ) {
    await releaseRemoteWriteClaim(context, {
      toolName: OPERATION,
      operationKey,
      claimToken,
    });
    return { ok: false, error: idempotencyConflict() };
  }

  const candidateEnvelopes: Record<string, ConnectedChatWriteCommandEnvelope> =
    {};
  for (const envelope of prepared.envelopes) {
    candidateEnvelopes[envelope.stepKey] = envelope;
  }

  const admission = await admitRemoteTask(context, {
    toolName: OPERATION,
    operationKey,
  });
  if (!admission.ok) {
    if (claim.kind === 'new') {
      await abandonCloudWriteReceipt(context, {
        toolName: OPERATION,
        operationKey,
        claimToken,
      });
    }
    return { ok: false, error: admission.error };
  }

  const deadline = new Date(Date.now() + CONNECTED_WRITE_DEADLINE_MS);
  const runEnvelope = async (stepKey: string) => {
    const envelope = candidateEnvelopes[stepKey];
    return envelope === undefined
      ? null
      : runPlannedStep(
          context,
          target,
          operationKey,
          claimToken,
          envelope,
          deadline,
        );
  };
  const failCompletedResponse = async (
    message: string,
  ): Promise<{ ok: false; error: ToolError }> => {
    await releaseRemoteWriteClaim(context, {
      toolName: OPERATION,
      operationKey,
      claimToken,
    });
    return {
      ok: false,
      error: toolError('failed_precondition', message),
    };
  };
  try {
    const create = await runEnvelope('chat-create');
    if (create === null) {
      return {
        ok: false,
        error: outcomeUnknown(context, operationKey, input.taskId),
      };
    }
    if (create.kind !== 'completed') {
      return await failStep(
        context,
        operationKey,
        claimToken,
        create,
        input.taskId,
      );
    }
    if (isRecord(create.response)) {
      const returnedChatId = readString(create.response, 'chatId');
      if (returnedChatId !== null && returnedChatId !== localChatId) {
        return {
          ok: false,
          error: outcomeUnknown(context, operationKey, input.taskId),
        };
      }
      if (create.response.success === false || create.response.ok === false) {
        return await failCompletedResponse('The chat could not be created.');
      }
    }

    const chatId = await externalChatId(context, target, localChatId);
    if (chatId === null) {
      return {
        ok: false,
        error: outcomeUnknown(context, operationKey, input.taskId),
      };
    }
    await recordRemoteTaskOrigin(context, target.remote, chatId);

    let delivery: 'started' | 'queued' | undefined;
    if (
      target.kind === 'work_entry' &&
      target.remote.direct === undefined &&
      input.prompt !== undefined
    ) {
      if (
        isRecord(create.response) &&
        readString(create.response, 'chatError') !== null
      ) {
        return await settleFirstMessageFailure(
          context,
          operationKey,
          claimToken,
          input.taskId,
        );
      }
      const firstChat =
        isRecord(create.response) && isRecord(create.response.chat)
          ? create.response.chat
          : null;
      const expectedMessageId = deterministicCloudWriteId(context, {
        toolName: OPERATION,
        operationKey,
        purpose: 'user-message',
      });
      if (
        firstChat === null ||
        firstChat.chatId !== localChatId ||
        firstChat.userMessageId !== expectedMessageId ||
        (firstChat.delivery !== 'started' && firstChat.delivery !== 'queued')
      ) {
        return {
          ok: false,
          error: outcomeUnknown(context, operationKey, input.taskId),
        };
      }
      delivery = firstChat.delivery;
    } else if (input.prompt !== undefined) {
      const send = await runEnvelope('chat-first-message');
      if (send === null) {
        return {
          ok: false,
          error: outcomeUnknown(context, operationKey, input.taskId),
        };
      }
      if (send.kind !== 'completed') {
        return await failStep(
          context,
          operationKey,
          claimToken,
          send,
          input.taskId,
          chatId,
        );
      }
      const sendEnvelope = candidateEnvelopes['chat-first-message'];
      if (sendEnvelope === undefined) {
        return {
          ok: false,
          error: outcomeUnknown(context, operationKey, input.taskId),
        };
      }
      const sent = readChatSendReceipt(send.response, {
        commandId: send.commandId,
        payload: sendEnvelope.payload,
      });
      if (sent === null || sent.chatId !== localChatId) {
        return {
          ok: false,
          error: outcomeUnknown(context, operationKey, input.taskId),
        };
      }
      delivery = sendDelivery(target.remote, sent.result);
    } else {
      for (const stepKey of expectedStepKeys.slice(1)) {
        const setter = await runEnvelope(stepKey);
        if (setter === null) {
          return {
            ok: false,
            error: outcomeUnknown(context, operationKey, input.taskId),
          };
        }
        if (setter.kind !== 'completed') {
          return await failStep(
            context,
            operationKey,
            claimToken,
            setter,
            input.taskId,
          );
        }
        if (
          isRecord(setter.response) &&
          (setter.response.success === false || setter.response.ok === false)
        ) {
          return await failCompletedResponse(
            'The chat was created, but one or more settings could not be applied.',
          );
        }
      }
    }
    return await settleSuccess(
      input,
      context,
      claimToken,
      target,
      operationKey,
      chatId,
      delivery,
    );
  } catch {
    return {
      ok: false,
      error: outcomeUnknown(context, operationKey, input.taskId),
    };
  }
}

async function prepare(
  input: HostTaskChatCreateInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolPrepareResult> {
  const organizationError = connectedOrganizationError(input);
  if (organizationError !== null) {
    return { ok: false, error: organizationError };
  }
  const authorization = await authorizeConnectedTaskCollection(
    input,
    context,
    remote,
  );
  if (!authorization.ok) return authorization;
  const receipt = await (context.db ?? prisma).agentCloudWriteReceipt.findFirst(
    {
      where: {
        agentConnectionId: context.connection.id,
        toolName: OPERATION,
        operationKey: input.idempotencyKey,
      },
      select: { argumentsHash: true, status: true, resultJson: true },
    },
  );
  if (receipt !== null) {
    if (
      receipt.argumentsHash !==
      cloudWriteArgumentsHash(argumentsFor(input, remote))
    ) {
      return { ok: false, error: idempotencyConflict() };
    }
    return {
      ok: true,
      resolvedTargets: [{ resourceKind: 'remote_task', displayName: 'Task' }],
    };
  }
  const resolved = await resolveTarget(input, context, remote, true);
  return resolved.ok
    ? {
        ok: true,
        resolvedTargets: [
          {
            resourceKind: 'remote_task',
            displayName: safeDisplayName(resolved.value.loaded.task.title),
          },
        ],
      }
    : resolved;
}

async function reconcile(
  input: HostTaskChatCreateInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
) {
  const organizationError = connectedOrganizationError(input);
  if (organizationError !== null) return toolErrorResult(organizationError);
  const authorization = await authorizeConnectedTaskCollection(
    input,
    context,
    remote,
  );
  if (!authorization.ok) return toolErrorResult(authorization.error);
  const row = await (context.db ?? prisma).agentCloudWriteReceipt.findFirst({
    where: {
      agentConnectionId: context.connection.id,
      toolName: OPERATION,
      operationKey: input.idempotencyKey,
    },
    select: { argumentsHash: true, status: true, resultJson: true },
  });
  if (row === null) return null;
  if (
    row.argumentsHash !== cloudWriteArgumentsHash(argumentsFor(input, remote))
  ) {
    return toolErrorResult(idempotencyConflict());
  }
  if (row.status !== 'COMPLETED') return null;
  const result = storedResult(row.resultJson);
  return result.ok
    ? toolSuccessResult(result.output, result.text)
    : toolErrorResult(result.error);
}

export const connectedTaskChatCreateRoute: ConnectedHostRoute<
  HostTaskChatCreateInput,
  HostTaskChatCreateResult
> = {
  connectedAuthorizeCollection: authorizeConnectedTaskCollection,
  connected: run,
  connectedPrepare: prepare,
  connectedReconcile: reconcile,
};
