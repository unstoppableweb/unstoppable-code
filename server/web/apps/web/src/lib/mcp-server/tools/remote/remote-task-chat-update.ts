/**
 * `task_chat_update` on a computer connected for agents (CAN-7445). Each
 * requested setting is one direct `chat:command` step, run in a fixed order
 * with a keyed receipt:
 *
 * - model: `chat.set_model`, with the provider read from the computer's model
 *   catalog before any step (the desktop also refuses a known mismatch);
 * - auto: `chat.patch_tab_settings {modelSelectionMode: 'auto'}`;
 * - thinking level, speed and plan mode: one `chat.patch_tab_settings` key
 *   each, worktree chats only (a Work Entry chat fails them with S4, S5, S7
 *   and S8, as on Portal);
 * - plugins: resolved against the live `plugin-catalog:list` before the first
 *   step, so an older computer (`host_unsupported`) or an unknown selection
 *   ends the call with nothing written; then
 *   `chat.patch_tab_settings {pluginSelections}`.
 *
 * A Work Entry chat is addressed like any chat on the computer, by its cowork
 * project and Work Entry, as a direct send is. A hosted patch carries no
 * compare-and-set, so it replaces a selection the person changed meanwhile.
 */
import type {
  RemoteControlChatAgentProviderType,
  RemoteControlChatTabPluginSelections,
} from '@canopy/protocol/remote-control/shell';
import type { ChatSettings } from '@canopy/protocol/portable-tasks';
import {
  cloudWriteArgumentsHash,
  readCloudWriteReceiptProgress,
  writeCloudWriteReceiptProgress,
} from '../../cloud-write-receipts';
import { safeDisplayName } from '../../display-name';
import type { ConnectedHostRoute } from '../../host-tool';
import type {
  HostTaskChatUpdateInput,
  HostTaskChatUpdateResult,
} from '../../host-wire/task-chat';
import {
  hostChatSummarySchema,
  hostTaskChatUpdateResultSchemaForInput,
} from '../../host-wire/task-chat';
import type { ResolvedRemote } from '../../remotes/types';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
  type ToolError,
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
  connectedChatWriteInProgressError,
  connectedChatWriteIdempotencyConflict,
  connectedChatWriteReceiptId,
  connectedChatWriteStep,
  connectedChatWriteUnknownError,
  isRecord,
  nonEmptyString,
  readConnectedChatWriteCommandPlan,
  readConnectedChatWriteStepProgress,
  readConnectedChatWritePluginSelections,
  reconcileConnectedChatWrite,
  refreshConnectedChatWriteTarget,
  releaseConnectedChatWriteClaim,
  resolveConnectedChatWriteTarget,
  writeConnectedChatWriteCommandPlan,
} from './chat-write-support';
import type {
  ConnectedChatWriteCommandEnvelope,
  ConnectedChatWriteCommandPlan,
  ConnectedChatWriteTarget,
} from './chat-write-support';
import { ConnectedCommandEnvelopeConflictError } from './create-support';
import { connectedReceipt } from './connected-receipt';
import { authorizeConnectedChatCollection } from './collection-authorization';
import { connectedOrganizationError } from './connected-organization';
import {
  connectedChatProviderModelError,
  connectedChatUpdateFieldMessages,
  connectedProviderType,
} from './chat-settings';
import { resolveConnectedChatPluginSelections } from './chat-update-support';
import { connectedRequestedModelPluginProvider } from './worktree-model-provider';
import { remoteNotFound } from './projection';
import { DIRECT_STATUS, directReadError } from './direct-reads';

const OPERATION = 'task_chat_update';
const SUCCESS_TEXT = 'Updated chat settings.';

type ChatSettingField = keyof ChatSettings;
type FieldStatuses = Partial<Record<ChatSettingField, 'applied' | 'failed'>>;
type UpdateOutcomeSnapshot = {
  version: 1;
  chat: HostTaskChatUpdateResult['chat'];
  fields: FieldStatuses;
  text: string;
};
type StoredUpdateResult = {
  kind: 'connected_task_chat_update_result';
  output: HostTaskChatUpdateResult;
  text: string;
};
type TaskKind = 'worktree' | 'work_entry';

const STEP_FIELDS: Record<string, ChatSettingField> = {
  'set-model': 'model',
  'set-auto': 'auto',
  'set-thinking-level': 'thinkingLevel',
  'set-speed': 'speed',
  'set-plan-mode': 'planMode',
  'set-plugins': 'plugins',
};
const SETTING_FIELD_ORDER: readonly ChatSettingField[] = [
  'model',
  'auto',
  'providerType',
  'thinkingLevel',
  'speed',
  'planMode',
  'plugins',
];

function canonicalArguments(
  input: HostTaskChatUpdateInput,
  remote: ResolvedRemote,
) {
  return {
    remoteId: remote.remoteId,
    taskId: input.taskId,
    chatId: input.chatId,
    settings: input.settings,
  };
}

function taskKind(target: ConnectedChatWriteTarget): TaskKind {
  return target.loaded.local.kind === 'worktree' ? 'worktree' : 'work_entry';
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

function fieldErrors(
  messages: Partial<Record<ChatSettingField, string>>,
  fields: FieldStatuses,
): string[] {
  return SETTING_FIELD_ORDER.flatMap((field) =>
    fields[field] === 'failed' && messages[field] !== undefined
      ? [messages[field]]
      : [],
  );
}

function storedResult(
  input: HostTaskChatUpdateInput,
  value: unknown,
): { output: HostTaskChatUpdateResult; text: string } | null {
  if (isRecord(value) && value.kind === 'connected_task_chat_update_result') {
    if (typeof value.text !== 'string') return null;
    const parsed = hostTaskChatUpdateResultSchemaForInput(input).safeParse(
      value.output,
    );
    return parsed.success ? { output: parsed.data, text: value.text } : null;
  }
  const parsed = hostTaskChatUpdateResultSchemaForInput(input).safeParse(value);
  return parsed.success ? { output: parsed.data, text: SUCCESS_TEXT } : null;
}

function outputFor(
  input: HostTaskChatUpdateInput,
  context: ServerAuthorizedToolContext,
  target: ConnectedChatWriteTarget,
  operationKey: string,
  fields: FieldStatuses,
  chat: HostTaskChatUpdateResult['chat'],
): HostTaskChatUpdateResult {
  return hostTaskChatUpdateResultSchemaForInput(input).parse({
    host: input.host,
    chat,
    fields,
    receipt: connectedReceipt(context, {
      operation: OPERATION,
      operationKey,
      receiptId: connectedChatWriteReceiptId(context, OPERATION, operationKey),
      projectId: target.loaded.task.projectId,
      taskId: input.taskId,
      chatId: input.chatId,
      status: 'completed',
    }),
  });
}

function cachedChatFor(
  input: HostTaskChatUpdateInput,
  target: ConnectedChatWriteTarget,
): HostTaskChatUpdateResult['chat'] {
  return hostChatSummarySchema.parse({
    ...target.loaded.chat,
    host: input.host,
    source: 'cached',
  });
}

async function releasePending(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  claimToken: string,
  error: ToolError,
): Promise<{ ok: false; error: ToolError }> {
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

async function readOutcomeSnapshot(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  claimToken: string,
): Promise<UpdateOutcomeSnapshot | null> {
  const progress = await readCloudWriteReceiptProgress(context, {
    toolName: OPERATION,
    operationKey,
    claimToken,
  });
  if (!isRecord(progress) || !isRecord(progress.connectedChatUpdate)) {
    return null;
  }
  const saved = progress.connectedChatUpdate;
  if (
    saved.version !== 1 ||
    !isRecord(saved.chat) ||
    !isRecord(saved.fields) ||
    typeof saved.text !== 'string'
  ) {
    return null;
  }
  const parsedChat = hostChatSummarySchema.safeParse(saved.chat);
  if (!parsedChat.success) return null;
  const fields: FieldStatuses = {};
  for (const field of SETTING_FIELD_ORDER) {
    const status = saved.fields[field];
    if (status !== undefined) {
      if (status !== 'applied' && status !== 'failed') return null;
      fields[field] = status;
    }
  }
  return {
    version: 1,
    chat: parsedChat.data,
    fields,
    text: saved.text,
  };
}

async function writeOutcomeSnapshot(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  claimToken: string,
  snapshot: UpdateOutcomeSnapshot,
): Promise<void> {
  const progress = await readCloudWriteReceiptProgress(context, {
    toolName: OPERATION,
    operationKey,
    claimToken,
  });
  const root = isRecord(progress) ? progress : {};
  await writeCloudWriteReceiptProgress(context, {
    toolName: OPERATION,
    operationKey,
    claimToken,
    progress: { ...root, connectedChatUpdate: snapshot },
  });
}

async function pluginSelections(
  input: HostTaskChatUpdateInput,
  context: ServerAuthorizedToolContext,
  target: ConnectedChatWriteTarget,
  requestedProviderType?: RemoteControlChatAgentProviderType,
): Promise<
  | { ok: true; selections: RemoteControlChatTabPluginSelections | undefined }
  | { ok: false; error: ToolError }
> {
  const itemIds = input.settings.plugins;
  if (itemIds === undefined) return { ok: true, selections: undefined };
  const address = connectedChatAddress(target.loaded);
  if (address === null) return { ok: false, error: remoteNotFound().error };
  let providerType = requestedProviderType;
  if (providerType === undefined) {
    // Provider selection is not an update field; without a new model, retain
    // the saved provider as the plugin-eligibility context.
    const providerResult = connectedProviderType(
      target.loaded.chat.settings.providerType,
    );
    if (providerResult.ok) providerType = providerResult.providerType;
  }
  const resolved = await resolveConnectedChatPluginSelections(
    context,
    target.remote,
    address.payload.projectId,
    itemIds,
    providerType,
  );
  return resolved.ok ? { ok: true, selections: resolved.selections } : resolved;
}

type StepValues = {
  selections: RemoteControlChatTabPluginSelections | undefined;
  providerType: RemoteControlChatAgentProviderType | undefined;
};

/**
 * One envelope per applicable setting. A retry rebuilds each saved step from
 * its saved address, selections and provider, so the receipt's envelope check
 * sees the same command even if the chat or the catalog moved on.
 */
function buildEnvelopes(
  input: HostTaskChatUpdateInput,
  target: ConnectedChatWriteTarget,
  kind: TaskKind,
  values: StepValues,
  messages: Partial<Record<ChatSettingField, string>>,
  savedPlan?: ConnectedChatWriteCommandPlan,
): ConnectedChatWriteCommandEnvelope[] | null {
  const settings = input.settings;
  const projectId = target.loaded.task.projectId;
  const isWorktree = kind === 'worktree';
  const live =
    savedPlan === undefined ? connectedChatAddress(target.loaded) : null;
  if (savedPlan === undefined && live === null) return null;
  const envelopes: ConnectedChatWriteCommandEnvelope[] = [];
  let incomplete = false;
  const add = (
    stepKey: string,
    type: ConnectedChatWriteCommandEnvelope['type'],
    extraPayload: (
      derived: Record<string, unknown>,
    ) => Record<string, unknown> | null,
    liveDerived: Record<string, unknown> = {},
  ) => {
    const saved = savedPlan?.envelopes[stepKey];
    const address =
      saved === undefined
        ? live
        : {
            target: saved.snapshot.target,
            payload: {
              projectId: nonEmptyString(saved.derived.localWorkspaceId),
              worktreeId: nonEmptyString(saved.derived.directWorktreeId),
              chatId: nonEmptyString(saved.derived.localChatId),
            },
          };
    if (
      address === null ||
      address.payload.projectId === null ||
      address.payload.worktreeId === null ||
      address.payload.chatId === null
    ) {
      incomplete = true;
      return;
    }
    const derived: Record<string, unknown> = saved?.derived ?? {
      localWorkspaceId: address.payload.projectId,
      directWorktreeId: address.payload.worktreeId,
      localChatId: address.payload.chatId,
      ...liveDerived,
    };
    const extra = extraPayload(derived);
    if (extra === null) {
      incomplete = true;
      return;
    }
    envelopes.push({
      projectId,
      stepKey,
      type,
      target: address.target,
      payload: {
        projectId: address.payload.projectId,
        worktreeId: address.payload.worktreeId,
        chatId: address.payload.chatId,
        ...extra,
      },
      derived,
    });
  };

  if (settings.model !== undefined && messages.model === undefined) {
    const model = settings.model;
    add(
      'set-model',
      'portal.chat.set_model',
      (derived) => {
        const providerType = connectedProviderType(
          nonEmptyString(derived.providerType) ?? undefined,
        );
        return providerType.ok && providerType.providerType !== undefined
          ? {
              model,
              providerType: providerType.providerType,
              selectionMode: 'manual',
            }
          : null;
      },
      values.providerType === undefined
        ? {}
        : { providerType: values.providerType },
    );
  }
  if (settings.auto === true && isWorktree && messages.auto === undefined) {
    add('set-auto', 'portal.chat.set_model', () => ({
      selectionMode: 'auto',
    }));
  }
  if (
    settings.thinkingLevel !== undefined &&
    isWorktree &&
    messages.thinkingLevel === undefined
  ) {
    const thinkingLevel = settings.thinkingLevel;
    add('set-thinking-level', 'portal.chat.set_thinking_level', () => ({
      thinkingLevel,
    }));
  }
  if (
    settings.speed !== undefined &&
    isWorktree &&
    messages.speed === undefined
  ) {
    const fastMode = settings.speed === 'fast';
    add('set-speed', 'portal.chat.set_fast_mode', () => ({ fastMode }));
  }
  if (
    settings.planMode !== undefined &&
    isWorktree &&
    messages.planMode === undefined
  ) {
    const planMode = settings.planMode;
    add('set-plan-mode', 'portal.chat.set_plan_mode', () => ({ planMode }));
  }
  if (settings.plugins !== undefined && messages.plugins === undefined) {
    add(
      'set-plugins',
      'portal.chat.set_plugin_selections',
      (derived) => {
        const selections = readConnectedChatWritePluginSelections(
          derived.selections,
        );
        return selections === null ? null : { selections };
      },
      values.selections === undefined ? {} : { selections: values.selections },
    );
  }
  return incomplete ? null : envelopes;
}

async function prepare(
  input: HostTaskChatUpdateInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolPrepareResult> {
  const organizationError = connectedOrganizationError(input);
  if (organizationError !== null) {
    return { ok: false, error: organizationError };
  }
  const inputError = connectedChatProviderModelError(input.settings);
  if (inputError !== null) return { ok: false, error: inputError };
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
    if (
      receipt.kind === 'completed' &&
      storedResult(input, receipt.result) === null
    ) {
      return {
        ok: false,
        error: toolError(
          'internal_error',
          'The saved chat settings result could not be read.',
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
  if (input.settings.model !== undefined) {
    const provider = await connectedRequestedModelPluginProvider(
      input.settings,
      {
        host: input.host,
        projectId: resolved.target.loaded.task.projectId,
      },
      context,
      resolved.target.remote,
    );
    if (!provider.ok) return provider;
  }
  return { ok: true, resolvedTargets: confirmationTargets(resolved.target) };
}

async function reconcile(
  input: HostTaskChatUpdateInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
) {
  const organizationError = connectedOrganizationError(input);
  if (organizationError !== null) {
    return toolErrorResult(organizationError);
  }
  const receipt = await reconcileConnectedChatWrite(
    context,
    OPERATION,
    input.idempotencyKey,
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
  const output = storedResult(input, receipt.result);
  return output === null
    ? toolErrorResult(
        toolError(
          'internal_error',
          'The saved chat settings result could not be read.',
        ),
      )
    : toolSuccessResult(output.output, output.text);
}

async function run(
  input: HostTaskChatUpdateInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<
  | { ok: true; output: HostTaskChatUpdateResult; text: string }
  | { ok: false; error: ToolError }
> {
  const operationKey = input.idempotencyKey;
  const inputError = connectedChatProviderModelError(input.settings);
  if (inputError !== null) return { ok: false, error: inputError };
  let claimToken: string | null = null;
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
      const output = storedResult(input, existing.result);
      return output === null
        ? {
            ok: false,
            error: connectedChatWriteUnknownError(
              context,
              OPERATION,
              operationKey,
            ),
          }
        : { ok: true, output: output.output, text: output.text };
    }
    let preflightTarget: ConnectedChatWriteTarget | null = null;
    let requestedProviderType: RemoteControlChatAgentProviderType | undefined;
    // The model's provider comes from the computer's catalog before the
    // claim, so a model it cannot place refuses with nothing written. A retry
    // reuses the provider saved with the step.
    if (existing.kind === 'missing' && input.settings.model !== undefined) {
      const preflight = await resolveConnectedChatWriteTarget(
        context,
        remote,
        input,
      );
      if (!preflight.ok) return preflight;
      const provider = await connectedRequestedModelPluginProvider(
        input.settings,
        {
          host: input.host,
          projectId: preflight.target.loaded.task.projectId,
        },
        context,
        preflight.target.remote,
      );
      if (!provider.ok) return provider;
      preflightTarget = preflight.target;
      requestedProviderType = provider.providerType;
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
      const output = storedResult(input, claim.result);
      return output === null
        ? {
            ok: false,
            error: connectedChatWriteUnknownError(
              context,
              OPERATION,
              operationKey,
            ),
          }
        : { ok: true, output: output.output, text: output.text };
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

    let target = preflightTarget;
    if (target === null) {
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
    const kind = taskKind(target);
    const messages = connectedChatUpdateFieldMessages(input.settings, kind);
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
        connectedChatWriteIdempotencyConflict(),
      );
    }

    const savedPlan =
      currentPlan.kind === 'saved' ? currentPlan.plan : undefined;
    if (
      savedPlan !== undefined &&
      (savedPlan.metadata.route !== OPERATION ||
        savedPlan.metadata.kind !== kind)
    ) {
      return await releasePending(
        context,
        operationKey,
        claimToken,
        connectedChatWriteIdempotencyConflict(),
      );
    }
    let resolvedSelections: RemoteControlChatTabPluginSelections | undefined;
    if (input.settings.plugins !== undefined) {
      if (savedPlan === undefined) {
        const selections = await pluginSelections(
          input,
          context,
          target,
          requestedProviderType,
        );
        if (!selections.ok) {
          if (claim.kind === 'new') {
            const abandoned = await abandon(context, operationKey, claimToken);
            return abandoned
              ? selections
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
        resolvedSelections = selections.selections;
      } else {
        const savedPluginStep = savedPlan.envelopes['set-plugins'];
        resolvedSelections =
          savedPluginStep === undefined
            ? undefined
            : (readConnectedChatWritePluginSelections(
                savedPluginStep.derived.selections,
              ) ?? undefined);
        if (resolvedSelections === undefined) {
          return await releasePending(
            context,
            operationKey,
            claimToken,
            connectedChatWriteIdempotencyConflict(),
          );
        }
      }
    }
    if (
      savedPlan === undefined &&
      input.settings.model !== undefined &&
      messages.model === undefined &&
      requestedProviderType === undefined
    ) {
      const provider = await connectedRequestedModelPluginProvider(
        input.settings,
        { host: input.host, projectId: target.loaded.task.projectId },
        context,
        target.remote,
      );
      if (!provider.ok) {
        return await releasePending(
          context,
          operationKey,
          claimToken,
          provider.error,
        );
      }
      requestedProviderType = provider.providerType;
    }
    const envelopes = buildEnvelopes(
      input,
      target,
      kind,
      { selections: resolvedSelections, providerType: requestedProviderType },
      messages,
      savedPlan,
    );
    if (envelopes === null) {
      return await releasePending(
        context,
        operationKey,
        claimToken,
        savedPlan === undefined
          ? connectedChatWriteUnknownError(context, OPERATION, operationKey)
          : connectedChatWriteIdempotencyConflict(),
      );
    }
    const plan = await writeConnectedChatWriteCommandPlan(
      context,
      OPERATION,
      operationKey,
      claimToken,
      {
        projectId: target.loaded.task.projectId,
        envelopes,
        metadata: { route: OPERATION, kind },
      },
    );
    if (plan === null) {
      return await releasePending(
        context,
        operationKey,
        claimToken,
        connectedChatWriteIdempotencyConflict(),
      );
    }
    if (
      plan.projectId !== target.loaded.task.projectId ||
      plan.metadata.route !== OPERATION ||
      plan.metadata.kind !== kind
    ) {
      return await releasePending(
        context,
        operationKey,
        claimToken,
        connectedChatWriteIdempotencyConflict(),
      );
    }

    const expectedStepKeys: string[] = [];
    for (const field of SETTING_FIELD_ORDER) {
      if (
        input.settings[field] === undefined ||
        messages[field] !== undefined
      ) {
        continue;
      }
      if (field === 'model') expectedStepKeys.push('set-model');
      if (field === 'auto' && kind === 'worktree') {
        expectedStepKeys.push('set-auto');
      }
      if (field === 'thinkingLevel' && kind === 'worktree') {
        expectedStepKeys.push('set-thinking-level');
      }
      if (field === 'speed' && kind === 'worktree') {
        expectedStepKeys.push('set-speed');
      }
      if (field === 'planMode' && kind === 'worktree') {
        expectedStepKeys.push('set-plan-mode');
      }
      if (field === 'plugins') expectedStepKeys.push('set-plugins');
    }
    const planStepKeys = Object.keys(plan.envelopes);
    if (
      expectedStepKeys.length !== planStepKeys.length ||
      expectedStepKeys.some((key) => plan.envelopes[key] === undefined)
    ) {
      return await releasePending(
        context,
        operationKey,
        claimToken,
        connectedChatWriteIdempotencyConflict(),
      );
    }

    const fields: FieldStatuses = {};
    for (const field of SETTING_FIELD_ORDER) {
      if (input.settings[field] !== undefined) {
        fields[field] = messages[field] === undefined ? 'applied' : 'failed';
      }
    }
    const deadline = new Date(Date.now() + 25_000);
    let hostOutdated = false;
    let stepApplied = false;
    for (const stepKey of expectedStepKeys) {
      const envelope = envelopes.find(
        (candidate) => candidate.stepKey === stepKey,
      );
      const field = STEP_FIELDS[stepKey];
      if (envelope === undefined || field === undefined) {
        return await releasePending(
          context,
          operationKey,
          claimToken,
          connectedChatWriteUnknownError(context, OPERATION, operationKey),
        );
      }
      const progress = await readConnectedChatWriteStepProgress(
        context,
        OPERATION,
        operationKey,
        claimToken,
        stepKey,
      );
      if (progress.kind === 'invalid') {
        return await releasePending(
          context,
          operationKey,
          claimToken,
          connectedChatWriteUnknownError(context, OPERATION, operationKey),
        );
      }
      const result = await connectedChatWriteStep(context, target.remote, {
        operation: OPERATION,
        operationKey,
        claimToken,
        stepKey,
        type: envelope.type,
        target: envelope.target,
        payload: envelope.payload,
        deadline,
      });
      if (result.kind === 'pending') {
        return await releasePending(
          context,
          operationKey,
          claimToken,
          result.outcomeUnknown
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
        result.kind === 'failed' ||
        result.kind === 'undelivered' ||
        (result.kind === 'completed' &&
          isRecord(result.response) &&
          (result.response.ok === false || result.response.success === false))
      ) {
        fields[field] = 'failed';
        // An older computer refuses a command it doesn't know with
        // `remote_channel_unavailable`: delivered, with no reply.
        if (
          result.kind === 'failed' &&
          result.delivered &&
          result.response === null
        ) {
          hostOutdated = true;
        }
      } else {
        stepApplied = true;
      }
    }
    // Nothing was written, so say the computer needs an update. The receipt
    // keeps the refused steps, so a same-key retry answers the same.
    if (hostOutdated && !stepApplied) {
      return await releasePending(
        context,
        operationKey,
        claimToken,
        directReadError(DIRECT_STATUS.hostOutdated),
      );
    }

    const priorSnapshot = await readOutcomeSnapshot(
      context,
      operationKey,
      claimToken,
    );
    const fieldMessages = fieldErrors(messages, fields);
    const snapshotText = [
      SUCCESS_TEXT,
      'The chat summary could not be refreshed; these cached details may not show the latest settings.',
      ...fieldMessages,
    ].join(' ');
    const snapshot: UpdateOutcomeSnapshot = {
      version: 1,
      chat: priorSnapshot?.chat ?? cachedChatFor(input, target),
      fields,
      text: snapshotText,
    };
    await writeOutcomeSnapshot(context, operationKey, claimToken, snapshot);

    let resultChat = snapshot.chat;
    let resultText = snapshot.text;
    if (expectedStepKeys.length > 0) {
      try {
        const refreshed = await refreshConnectedChatWriteTarget(
          context,
          target,
          input.chatId,
          deadline,
        );
        if (refreshed.ok) {
          resultChat = hostChatSummarySchema.parse({
            ...refreshed.value.chat,
            host: input.host,
          });
          resultText = [SUCCESS_TEXT, ...fieldMessages].join(' ');
        }
      } catch {
        // The setter outcomes are already durable. Return the honest cached
        // summary instead of turning an applied update into an unknown result.
      }
    }
    const output = outputFor(
      input,
      context,
      target,
      operationKey,
      fields,
      resultChat,
    );
    const stored = await completeConnectedChatWrite(
      context,
      OPERATION,
      operationKey,
      claimToken,
      {
        kind: 'connected_task_chat_update_result',
        output,
        text: resultText,
      } satisfies StoredUpdateResult,
    );
    const parsed = storedResult(input, stored);
    return parsed === null
      ? {
          ok: false,
          error: connectedChatWriteUnknownError(
            context,
            OPERATION,
            operationKey,
          ),
        }
      : {
          ok: true,
          output: parsed.output,
          text: parsed.text,
        };
  } catch (error) {
    return claimToken === null
      ? {
          ok: false,
          error: toolError(
            'unavailable',
            'Chat settings could not be updated.',
          ),
        }
      : releasePending(
          context,
          operationKey,
          claimToken,
          error instanceof ConnectedCommandEnvelopeConflictError
            ? connectedChatWriteIdempotencyConflict()
            : connectedChatWriteUnknownError(context, OPERATION, operationKey),
        );
  }
}

export const connectedTaskChatUpdateRoute: ConnectedHostRoute<
  HostTaskChatUpdateInput,
  HostTaskChatUpdateResult
> = {
  connected: run,
  connectedPrepare: prepare,
  connectedReconcile: reconcile,
  connectedAuthorizeCollection: authorizeConnectedChatCollection,
};
