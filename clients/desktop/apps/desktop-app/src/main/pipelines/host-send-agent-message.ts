import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import {
  modelDefaultsScope,
  readModelDefaults,
  type ModelDefaultsScope,
} from '@canopy/core-runtime/node/preferences/domain';
import type {
  PipelineHostActionCaller,
  PipelineHostActionControls,
  PipelineHostActionResult,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import {
  PipelineHostRefusal,
  type PipelineHostFailureReason,
} from '@canopy/execution-engine/pipelines/host-actions';
import {
  emptySendAgentMessageOutputs,
  parsePipelineChatSendRecord,
  SEND_AGENT_MESSAGE_AUTHORITY_INPUTS,
  type ResolvedSendAgentMessageInputs,
  type SendAgentMessageSettings,
  type SendAgentMessageSteerUnavailableReason,
} from '@canopy/execution-engine/pipelines/host-send-agent-message';
import { acceptedInputReceiptSchema } from '@canopy/desktop-shared/lib/chat-send-actions';
import { interpolateAutomationIfCommandOutput } from '@canopy/desktop-shared/lib/automations';
import { mapConfiguredPromptText } from '@canopy/protocol/configured-prompt-references';
import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_CHAT_ALIAS,
  BOT_PRIMARY_SCOPE_ID,
  isBotId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import {
  NO_PRIMARY_CHAT_MESSAGE,
  isBotPrimaryAlias,
  resolveBotPrimaryAddress,
} from '../bots/primary-chat';
import {
  automationPrimaryTabForStep,
  rememberAutomationPrimaryTabForStep,
  type AutomationPrimaryTab,
} from '../automations/automation-primary-tab';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  getExecutionHarnessForModel,
  getProviderForModel,
  hasAnySelections,
  isInheritingAgentModel,
  modelConfigForProviderSupportsFastMode,
  resolveKnownModel,
  type AgentModelConfig,
  type AgentProviderType,
  type ChatAttachmentPromptContext,
  type ChatSendAutomationDispatch,
  type ChatSendTurnOverride,
  type ChatTabPluginSelections,
  type FileReference,
  type ModelHarness,
  type WorkspaceType,
} from '@canopy/desktop-shared/types';
import { AGENT_MODEL_PREFIX } from '@canopy/execution-engine/types/agent-models';
import type {
  PipelineChatSendRecord,
  PipelinePackageCapabilityOverlay,
} from '@canopy/execution-engine/types/pipeline';
import { z } from 'zod';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import type { ConcreteModelCreditsRefusal } from '../lib/default-model-lane-resolver';
import { dispatchPipelineProjectBotAction } from '../agent-actions/desktop-project-bot-port';
import {
  pipelineTrustedCaller,
  type PipelineTrustedCaller,
} from '../agent-messaging/pipeline-caller';
import type {
  PipelineNativeGrantSeed,
  PipelineNewChatSeed,
} from '../agent-messaging/send-orchestration';
import {
  resolvePipelineNativeGrant,
  sameNativeGrantAuthority,
} from '../automations/chat-automation-native-grant';
import type { PipelineNativeGrant } from './pipeline-local-metadata-store';
import type { ExistingTabDispatchOptions } from '../agent-messaging/turn-override';
import { MessageSavedWithoutTurnError } from '../agent-messaging/message-saved-error';
import type { PipelineSenderSource } from '../agent-messaging/sender-context';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { ServedChatReadOptions } from '../services/served-chat-dispatch';
import { ADVISOR_ACCESS_DISABLED_MESSAGE } from '../lib/app-advisor-project-agent-access';
import {
  logMainProcessError,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import {
  abortError,
  DIFFERENT_INPUTS_MESSAGE,
  errorType,
  waitOrAbort,
} from './host-create-entry';
import {
  createSendFingerprint,
  readSendJournal,
  writeSendJournal,
  type SendJournalRecord,
} from './host-send-agent-message-state';
import {
  HostTaskLookupError,
  HostTaskNotFoundError,
  projectUnavailable,
  resolveTask,
  type PipelineHostOwnerCheck,
} from './host-task-resolution';
import { runLiveSendStep } from './live-send-steps';

function botIdOf(id: string): BotId {
  if (!isBotId(id)) throw new Error('A Bot target holds a malformed Bot ID');
  return id;
}

const LABEL = 'send-agent-message';

const TRANSCRIPT_RECHECK_MS = 250;

export interface SendAgentMessageHostDeps {
  assertTargetOwner: PipelineHostOwnerCheck;
  resolveBot?: Parameters<typeof resolveTask>[2];
  dispatch?: typeof dispatchPipelineProjectBotAction;
  hasTranscriptMessage?: (
    scope: { projectId: string; worktreeId: string },
    chatId: string,
    messageId: string,
  ) => Promise<boolean>;
  transcriptRecheckMs?: number;
  resolveNativeGrant?: (
    caller: PipelineHostActionCaller,
  ) => Promise<PipelineNativeGrant | undefined>;
  primaryTab?: typeof automationPrimaryTabForStep;
  rememberPrimaryTab?: typeof rememberAutomationPrimaryTabForStep;
}

interface SendTarget {
  kind: 'project' | 'bot';
  id: string;
  taskId: string;
  tabsProjectId: string;
  workspaceType?: WorkspaceType;
  chatId?: string;
  primaryTab?: AutomationPrimaryTab;
  primaryScopeTab?: true;
  primary?: { defaulted: boolean };
  baseOutputs: Record<string, string>;
}

const portResponseSchema = z.union([
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({
    ok: z.literal(false),
    error: z.object({ code: z.string(), message: z.string() }),
  }),
]);

type PortResponse = z.infer<typeof portResponseSchema>;

interface PortError {
  code: string;
  message: string;
}

type AcceptedInput = z.infer<typeof acceptedInputReceiptSchema>;

const creationReceiptSchema = z.object({
  address: z.union([
    z.object({ projectId: z.string(), taskId: z.string(), chatId: z.string() }),
    z.object({ botId: z.string(), taskId: z.string(), chatId: z.string() }),
  ]),
  chatCreated: z.boolean(),
  input: acceptedInputReceiptSchema.optional(),
});

const steeredReceiptSchema = z.object({
  queuedMessageId: z.string(),
  disposition: z.literal('steered'),
});

const CHAT_UNREADABLE_MESSAGE =
  "This step's earlier attempt couldn't be read. Check the chat before retrying.";

const TIMED_OUT_MESSAGE =
  'Timed out before the chat confirmed the message. Check the chat before retrying: a retry sends it again.';

const TIMED_OUT_UNSENT_MESSAGE =
  'Timed out before the message could be sent. Nothing was sent.';

const TIMEOUT_SETTLE_MS = 3_000;

const STEER_TIMED_OUT_MESSAGE =
  'Timed out while steering the message. The chat had already queued it.';

const STEER_FAILED_MESSAGE =
  "The message is queued, but it couldn't be steered into the running turn.";

const AGENT_AUTHORITY_MESSAGE =
  "Agent-started pipelines can't change an existing chat's model, plan mode, approval mode, or plugins.";

const AGENT_FILE_REFERENCES_MESSAGE =
  'Agent-started pipelines can\'t send "file_references". Use "text_references" instead.';

const ATTACHMENT_PATHS_MESSAGE = `${LABEL} "attachment_paths" must name files in the task's attachments folder`;

function failure(
  target: SendTarget,
  failureReason: PipelineHostFailureReason,
  error: string,
  outputs: Record<string, string> = {},
  chatSend?: PipelineChatSendRecord,
): PipelineHostActionResult {
  return {
    status: 'failure',
    failureReason,
    error,
    outputs: { ...target.baseOutputs, ...outputs },
    ...(chatSend !== undefined ? { chatSend } : {}),
  };
}

function chatNotInTask(chatId: string, taskId: string): string {
  return `Chat \`${chatId}\` isn't in task \`${taskId}\``;
}

function mapRefusal(
  target: SendTarget,
  error: PortError,
  outputs: Record<string, string> = {},
  chatSend?: PipelineChatSendRecord,
): PipelineHostActionResult {
  const fail = (
    reason: PipelineHostFailureReason,
    message: string,
  ): PipelineHostActionResult =>
    failure(target, reason, message, outputs, chatSend);
  switch (error.code) {
    case 'agent_origin_unavailable':
      return fail('not_found', error.message);
    case 'unknown_bot':
    case 'not_found':
      if (target.chatId !== undefined) {
        return fail('not_found', chatNotInTask(target.chatId, target.taskId));
      }
      return fail(
        'not_found',
        target.kind === 'project'
          ? projectUnavailable(target.id)
          : `Bot \`${target.id}\` isn't available to this pipeline`,
      );
    case 'advisor_access_disabled':
      return fail('advisor_access_disabled', ADVISOR_ACCESS_DISABLED_MESSAGE);
    case 'owner_context_unavailable':
      return fail(
        'owner_context_unavailable',
        "This pipeline's owner can't be checked right now. Try again.",
      );
    case 'validation_failed':
    case 'invalid_payload':
      return fail('validation_failed', error.message);
    case 'invalid_target':
    case 'stale_ui_state':
    case 'missing_capability':
      return fail('target_not_ready', error.message);
    case 'in_progress':
      return fail(
        'target_not_ready',
        'An earlier attempt of this step is still running.',
      );
    case 'unsupported_action':
      return fail('unsupported_action', error.message);
    case 'authorization_conflict':
      return fail('authorization_conflict', error.message);
    case 'idempotency_conflict':
      return fail('authorization_conflict', DIFFERENT_INPUTS_MESSAGE);
    default:
      throw new Error(
        `${LABEL} failed with an unexpected ${error.code} refusal`,
      );
  }
}

async function resolveSendTarget(
  inputs: ResolvedSendAgentMessageInputs,
  caller: PipelineHostActionCaller,
  deps: SendAgentMessageHostDeps,
  source: PipelineSenderSource,
): Promise<SendTarget> {
  const requested = inputs.target;
  const primaryTab =
    requested.kind === 'bot' &&
    requested.taskId === BOT_PRIMARY_SCOPE_ID &&
    requested.chatId === undefined &&
    inputs.replaceEmptyChat === true
      ? ((await (deps.primaryTab ?? automationPrimaryTabForStep)(caller)) ??
        undefined)
      : undefined;
  const { target } = await resolveTask(
    requested.kind === 'project'
      ? {
          kind: 'project',
          projectId: requested.projectId,
          taskId: requested.taskId,
        }
      : { kind: 'bot', botId: requested.botId, taskId: requested.taskId },
    caller,
    deps.resolveBot,
    true,
  ).catch(async (error: unknown) => {
    if (
      error instanceof HostTaskNotFoundError ||
      error instanceof HostTaskLookupError
    )
      await checkMissingTargetAuthor(
        source,
        requested,
        () => deps.assertTargetOwner(caller, error.target),
        error instanceof HostTaskLookupError,
      );
    throw error;
  });
  await deps.assertTargetOwner(caller, target);
  const primary =
    target.kind === 'bot' && primaryTab === undefined
      ? await primarySendChat(target.botId, target.taskId, requested.chatId)
      : undefined;
  const chatId = primary?.chatId ?? requested.chatId;
  const chatOutputs: Record<string, string> =
    chatId !== undefined ? { chat_id: chatId } : {};
  const resolved: SendTarget =
    target.kind === 'project'
      ? {
          kind: 'project',
          id: target.projectId,
          taskId: requested.taskId,
          tabsProjectId: target.projectId,
          workspaceType: target.workspaceType,
          ...(chatId !== undefined ? { chatId } : {}),
          baseOutputs: {
            ...emptySendAgentMessageOutputs(),
            project_id: target.projectId,
            task_id: requested.taskId,
            ...chatOutputs,
          },
        }
      : {
          kind: 'bot',
          id: target.botId,
          taskId: primary ? BOT_PRIMARY_SCOPE_ID : target.taskId,
          tabsProjectId: projectIdForBotId(target.botId),
          ...(chatId !== undefined ? { chatId } : {}),
          ...(primaryTab ? { primaryTab } : {}),
          ...(primary ? { primary: { defaulted: primary.defaulted } } : {}),
          baseOutputs: {
            ...emptySendAgentMessageOutputs(),
            bot_id: target.botId,
            task_id: primary ? BOT_PRIMARY_SCOPE_ID : target.taskId,
            ...chatOutputs,
          },
        };
  if (resolved.kind === 'bot' && inputs.mode === 'steer') {
    throw new PipelineHostRefusal(
      'unsupported_action',
      "Bot chats can't be steered",
    );
  }
  if (chatId !== undefined) {
    const { readTaskTabs } = await import('../project-discovery/runtime-state');
    const tabs = await readTaskTabs(resolved.tabsProjectId, resolved.taskId);
    const tab = tabs.find(
      (candidate) => candidate.chatId === chatId && candidate.kind === 'chat',
    );
    if (!tab) {
      await checkMissingTargetAuthor(source, requested);
      throw new PipelineHostRefusal(
        'not_found',
        chatNotInTask(chatId, resolved.taskId),
      );
    }
    if (tab.readOnly) {
      throw new PipelineHostRefusal(
        'unsupported_action',
        `Chat \`${chatId}\` is read-only`,
      );
    }
  }
  return resolved;
}

async function primarySendChat(
  botId: string,
  taskId: string,
  chatId: string | undefined,
): Promise<{ chatId: string; defaulted: boolean } | undefined> {
  if (
    chatId === undefined
      ? taskId !== BOT_PRIMARY_SCOPE_ID
      : !isBotPrimaryAlias(chatId)
  )
    return undefined;
  const { ensureBotRegistryLoaded } =
    await import('../project-discovery/bots/registry');
  await ensureBotRegistryLoaded();
  const resolution = resolveBotPrimaryAddress({
    botId,
    taskId,
    chatId: BOT_PRIMARY_CHAT_ALIAS,
  });
  if (resolution.kind === 'no_primary')
    throw new PipelineHostRefusal('not_found', NO_PRIMARY_CHAT_MESSAGE);
  return {
    chatId: resolution.address.chatId,
    defaulted: chatId === undefined,
  };
}

async function checkMissingTargetAuthor(
  source: PipelineSenderSource,
  target: ResolvedSendAgentMessageInputs['target'],
  authorize?: () => Promise<void>,
  incomplete = false,
): Promise<void> {
  if (!source.agentOrigin) return;
  const { revalidatePipelineAuthorTarget, isAgentSenderContextError } =
    await import('../agent-messaging/sender-context');
  try {
    if (
      (await revalidatePipelineAuthorTarget(source, target, authorize)) &&
      incomplete
    )
      throw new PipelineHostRefusal(
        'owner_context_unavailable',
        "This workflow's author chat can't be checked right now. Try again.",
      );
  } catch (error) {
    if (!isAgentSenderContextError(error)) throw error;
    if (error.code === 'agent_origin_unavailable')
      throw new PipelineHostRefusal('not_found', error.message);
    if (error.code === 'owner_context_unavailable')
      throw new PipelineHostRefusal(error.code, error.message);
  }
}

function senderSource(
  caller: PipelineHostActionCaller,
  trusted: PipelineTrustedCaller,
): PipelineSenderSource {
  const pipelineId = caller.pipelineId ?? caller.executionId;
  const { initiator } = caller;
  return {
    executionId: trusted.executionId,
    pipelineId,
    stepId: trusted.stepId,
    pipelineName: caller.pipelineName || pipelineId,
    ...(initiator?.kind === 'automation'
      ? {
          automation: {
            automationId: initiator.automationId,
            automationName: initiator.automationName || initiator.automationId,
          },
        }
      : {}),
    ...(caller.initiationSource === 'automation' &&
    initiator?.kind !== 'automation'
      ? { automationContinuation: true as const }
      : {}),
    owner: trusted.owner,
    ...(trusted.agentOrigin !== undefined
      ? { agentOrigin: trusted.agentOrigin }
      : {}),
    botModeOrigins: trusted.botModeOrigins,
  };
}

const AUTHORITY_SETTINGS: Record<
  (typeof SEND_AGENT_MESSAGE_AUTHORITY_INPUTS)[number],
  (settings: SendAgentMessageSettings) => boolean
> = {
  approval_mode: (settings) => settings.approvalMode !== undefined,
  model: (settings) => settings.model !== undefined,
  plan_mode: (settings) => settings.planMode !== undefined,
  plugins: (settings) => (settings.plugins?.length ?? 0) > 0,
  plugin_selections: (settings) => settings.pluginSelections !== undefined,
  plugin_collection_id: (settings) => settings.pluginSelections !== undefined,
};

function modelConfigOf(
  settings: SendAgentMessageSettings,
  providerType?: AgentProviderType,
): AgentModelConfig | undefined {
  const speed =
    settings.speed !== undefined &&
    providerType !== undefined &&
    !modelConfigForProviderSupportsFastMode(providerType)
      ? 'standard'
      : settings.speed;
  const config: AgentModelConfig = {
    ...(settings.thinkingEffort !== undefined
      ? { thinkingLevel: settings.thinkingEffort }
      : {}),
    ...(settings.fastMode !== undefined ? { fastMode: settings.fastMode } : {}),
    ...(speed !== undefined ? { speed, fastMode: speed === 'fast' } : {}),
  };
  return Object.keys(config).length > 0 ? config : undefined;
}

function validation(message: string): PipelineHostRefusal {
  return new PipelineHostRefusal('validation_failed', message);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ResolvedSend {
  text: string;
  composition?: {
    fileReferences?: FileReference[];
    attachmentPaths?: string[];
    attachmentPromptContexts?: ChatAttachmentPromptContext[];
    inputMode?: 'typed' | 'voice';
  };
  turnOverride?: ChatSendTurnOverride;
  newChatSeed?: PipelineNewChatSeed;
  reuseStarterChat?: true;
  newChat?: true;
  automationDispatch?: ChatSendAutomationDispatch;
  nativeGrant?: PipelineNativeGrantSeed;
}

interface ResolvedSettings {
  turnOverride?: ChatSendTurnOverride;
  newChatSeed?: PipelineNewChatSeed;
  selections?: ChatTabPluginSelections;
  model?: string;
}

interface ExistingChatOverride {
  tab: ExistingTabDispatchOptions;
  override: ChatSendTurnOverride;
}

async function resolveExistingChatOverride(
  target: SendTarget,
  chatId: string,
  settings: SendAgentMessageSettings,
  unattended: boolean,
  read: ServedChatReadOptions,
): Promise<ExistingChatOverride> {
  const [chatService, turn] = await Promise.all([
    import('../services/chat-service'),
    import('../agent-messaging/turn-override'),
  ]);
  let tab: ExistingTabDispatchOptions;
  try {
    tab = await chatService.buildExistingTabDispatchOptions(
      target.tabsProjectId,
      target.taskId,
      chatId,
      read,
    );
  } catch (error) {
    if (error instanceof chatService.ExistingTabDispatchTargetNotFoundError) {
      throw new PipelineHostRefusal(
        'not_found',
        chatNotInTask(chatId, target.taskId),
      );
    }
    throw (await settingsUnservedRefusal(error)) ?? error;
  }
  const modelConfig = modelConfigOf(settings);
  try {
    const override = await turn.resolveChatTurnOverride(
      { projectId: target.tabsProjectId, worktreeId: target.taskId, chatId },
      tab,
      {
        approvalCompatibleDefault: unattended,
        ...(settings.model !== undefined ? { model: settings.model } : {}),
        ...(modelConfig ? { modelConfig } : {}),
        ...(settings.planMode !== undefined
          ? { planMode: settings.planMode }
          : {}),
        ...(settings.approvalMode !== undefined
          ? { approvalMode: settings.approvalMode }
          : {}),
        ...(settings.plugins?.length ? { plugins: settings.plugins } : {}),
        ...(settings.pluginSelections
          ? { pluginSelections: settings.pluginSelections }
          : {}),
      },
    );
    return { tab, override };
  } catch (error) {
    throw validation(messageOf(error));
  }
}

async function settingsUnservedRefusal(
  error: unknown,
): Promise<PipelineHostRefusal | undefined> {
  const { TaskChatSettingsUnservedError } =
    await import('../project-discovery/runtime-state');
  return error instanceof TaskChatSettingsUnservedError
    ? new PipelineHostRefusal('target_not_ready', error.message)
    : undefined;
}

function existingChatRuntime({ tab, override }: ExistingChatOverride): {
  providerType?: AgentProviderType;
  executionHarness?: ModelHarness;
  selectedRepoId?: string;
} {
  const providerType = override.providerType ?? tab.providerType;
  const executionHarness =
    override.executionHarness ??
    tab.executionHarness ??
    (tab.model ? getExecutionHarnessForModel(tab.model) : undefined);
  return {
    ...(providerType !== undefined ? { providerType } : {}),
    ...(executionHarness !== undefined ? { executionHarness } : {}),
    ...(tab.selectedRepoId !== undefined
      ? { selectedRepoId: tab.selectedRepoId }
      : {}),
  };
}

async function finishExistingChat(
  target: SendTarget,
  chatId: string,
  { tab, override: resolved }: ExistingChatOverride,
  referencedPluginSelections: ChatTabPluginSelections | undefined,
  read: ServedChatReadOptions,
): Promise<ResolvedSettings> {
  let override = resolved;
  if (referencedPluginSelections) {
    const { mergePluginSelections } =
      await import('../lib/plugin-selection-utils');
    const pluginSelections = mergePluginSelections(
      resolved.pluginSelections ?? tab.pluginSelections,
      referencedPluginSelections,
    );
    if (pluginSelections) override = { ...resolved, pluginSelections };
  }
  const chatService = await import('../services/chat-service');
  try {
    await chatService.assertTerminalChatAcceptsSettings(
      { projectId: target.tabsProjectId, worktreeId: target.taskId, chatId },
      {
        ...(override.resetRuntime
          ? {
              providerType: override.providerType,
              executionHarness: override.executionHarness,
            }
          : {}),
        ...(override.model !== undefined ? { model: override.model } : {}),
        ...(override.modelConfig ? { modelConfig: override.modelConfig } : {}),
        ...(override.planMode !== undefined
          ? { planMode: override.planMode }
          : {}),
        ...(override.approvalMode
          ? { approvalMode: override.approvalMode }
          : {}),
        ...(override.pluginSelections
          ? { pluginSelections: override.pluginSelections }
          : {}),
      },
      read,
    );
  } catch (error) {
    throw (
      (await settingsUnservedRefusal(error)) ?? validation(messageOf(error))
    );
  }
  return {
    ...(Object.keys(override).some((key) => key !== 'version')
      ? { turnOverride: override }
      : {}),
    ...(override.pluginSelections
      ? { selections: override.pluginSelections }
      : {}),
    ...(override.model !== undefined ? { model: override.model } : {}),
  };
}

function projectDefaultsScope(target: SendTarget): ModelDefaultsScope {
  return modelDefaultsScope({
    coworkProject: target.workspaceType === 'cowork',
  });
}

async function withAutomationThinking(
  settings: SendAgentMessageSettings,
  caller: PipelineHostActionCaller,
  target: SendTarget,
): Promise<SendAgentMessageSettings> {
  if (
    caller.initiator?.kind !== 'automation' ||
    target.chatId !== undefined ||
    settings.model === undefined ||
    settings.thinkingEffort !== undefined
  )
    return settings;
  const model = resolveKnownModel(settings.model);
  const providerType =
    model === undefined ? undefined : getProviderForModel(model);
  if (providerType === undefined) return settings;
  const { readPreferencesFile } = await import('../lib/preferences-store');
  const preferences = await readPreferencesFile();
  const savedLevel = readModelDefaults(
    preferences,
    target.kind === 'bot' ? 'chat' : projectDefaultsScope(target),
  ).byProvider?.[providerType]?.thinkingLevel;
  const thinkingLevel =
    target.kind === 'bot'
      ? (preferences.appAdvisorThinkingLevel ?? savedLevel)
      : savedLevel;
  return thinkingLevel === undefined
    ? settings
    : { ...settings, thinkingEffort: thinkingLevel };
}

async function automationPluginDefaults(
  caller: PipelineHostActionCaller,
  target: SendTarget,
): Promise<ChatTabPluginSelections | undefined> {
  if (
    caller.initiator?.kind !== 'automation' ||
    target.kind !== 'bot' ||
    target.chatId !== undefined
  )
    return undefined;
  const [{ readPreferencesFile }, { readBotTurnPluginSelections }] =
    await Promise.all([
      import('../lib/preferences-store'),
      import('../bots/bot-settings'),
    ]);
  const defaults = await readBotTurnPluginSelections(
    botIdOf(target.id),
    await readPreferencesFile(),
  );
  return defaults && hasAnySelections(defaults) ? defaults : undefined;
}

interface NewChatModel {
  model?: string;
  providerType?: AgentProviderType;
  executionHarness?: ModelHarness;
}

async function runWorkOwner(
  target: SendTarget,
  { owner }: PipelineSenderSource,
): Promise<WorkOwner | undefined> {
  if (
    target.kind !== 'project' ||
    (owner.kind !== 'organization' && owner.kind !== 'personal')
  )
    return undefined;
  const { resolveRunWorkOwner, RUN_OWNER_NOT_BILLABLE } =
    await import('../agents/work-owner');
  const workOwner = await resolveRunWorkOwner(target.id, owner);
  if (workOwner === undefined)
    throw new PipelineHostRefusal('target_not_ready', RUN_OWNER_NOT_BILLABLE);
  return workOwner;
}

async function resolveNewChatModel(
  settings: SendAgentMessageSettings,
  target: SendTarget,
  source: PipelineSenderSource,
  unattended: boolean,
): Promise<NewChatModel> {
  if (settings.model === undefined) return {};
  const known = resolveKnownModel(settings.model);
  if (known === undefined) {
    throw validation(`${LABEL} "model" isn't a model this app knows`);
  }
  let model = known;
  if (isInheritingAgentModel(known)) {
    const { pinInheritingAgentToDestination } =
      await import('../agents/agent-default-model');
    const workOwner = await runWorkOwner(target, source);
    try {
      model = await pinInheritingAgentToDestination(
        known,
        target.kind === 'bot' ? target.tabsProjectId : target.id,
        {
          ...(unattended && { approvalCompatibleDefault: true }),
          ...(workOwner && { workOwner }),
        },
      );
    } catch (error) {
      throw validation(messageOf(error));
    }
  }
  const providerType = getProviderForModel(model);
  if (providerType === undefined) {
    throw validation(`${LABEL} "model" isn't available right now`);
  }
  const executionHarness = getExecutionHarnessForModel(model);
  return {
    model: target.kind === 'bot' ? model : known,
    providerType,
    ...(executionHarness !== undefined ? { executionHarness } : {}),
  };
}

async function resolveDefaultRuntime(
  target: SendTarget,
  source: PipelineSenderSource,
  unattended: boolean,
): Promise<NewChatModel | undefined> {
  const workOwner = await runWorkOwner(target, source);
  const [{ readPreferencesFile }, lanes] = await Promise.all([
    import('../lib/preferences-store'),
    import('../lib/default-model-lane-resolver'),
  ]);
  const preferences = await readPreferencesFile();
  const scope = projectDefaultsScope(target);
  const model =
    target.kind === 'bot'
      ? (
          await (
            await import('../agents/agent-default-model')
          ).resolveBotChatStartSelection(preferences, target.tabsProjectId)
        ).model
      : (
          await lanes.resolveOptionalLaneAwareDefaultSelection(
            preferences,
            scope,
            { workspaceId: target.id, ...(workOwner && { workOwner }) },
            unattended
              ? lanes.approvalCompatibleDefaultProvider(preferences, scope)
              : undefined,
          )
        ).selection?.model;
  if (model === undefined) return undefined;
  const providerType = getProviderForModel(model);
  if (providerType === undefined) return undefined;
  const executionHarness = getExecutionHarnessForModel(model);
  return {
    providerType,
    ...(executionHarness !== undefined ? { executionHarness } : {}),
  };
}

async function newChatInterfaceMode(
  settings: SendAgentMessageSettings,
  named: NewChatModel,
  defaults: NewChatModel | undefined,
  automation: boolean,
): Promise<SendAgentMessageSettings['interfaceMode']> {
  const mode = settings.interfaceMode;
  if (mode === undefined) return undefined;
  if (!automation) {
    if (named.providerType !== undefined && named.providerType !== 'claude') {
      throw validation(
        `${LABEL} "interface_mode" applies only to Claude models`,
      );
    }
    return mode;
  }
  const providerType = named.providerType ?? defaults?.providerType;
  if (providerType !== 'claude') return undefined;
  const { getPersistedClaudeChatInterfaceMode } =
    await import('../lib/claude-tui-chats');
  return getPersistedClaudeChatInterfaceMode(mode);
}

async function resolveNewChat(
  settings: SendAgentMessageSettings,
  named: NewChatModel,
  defaults: NewChatModel | undefined,
  automation: boolean,
  referencedPluginSelections: ChatTabPluginSelections | undefined,
  pluginDefaults?: ChatTabPluginSelections,
): Promise<ResolvedSettings> {
  const { model, providerType } = named;
  const interfaceMode = await newChatInterfaceMode(
    settings,
    named,
    defaults,
    automation,
  );
  let selections: ChatTabPluginSelections | undefined;
  if (
    settings.plugins?.length ||
    settings.pluginSelections ||
    referencedPluginSelections
  ) {
    const [{ resolveAutomationPromptPlugins }, { mergePluginSelections }] =
      await Promise.all([
        import('../agent-messaging/turn-override'),
        import('../lib/plugin-selection-utils'),
      ]);
    let direct: ChatTabPluginSelections | undefined;
    try {
      direct = await resolveAutomationPromptPlugins(
        pluginDefaults,
        settings.plugins,
        settings.pluginSelections,
      );
    } catch (error) {
      throw validation(messageOf(error));
    }
    selections = referencedPluginSelections
      ? mergePluginSelections(direct, referencedPluginSelections)
      : direct;
  }
  const modelConfig = modelConfigOf(
    settings,
    providerType ?? defaults?.providerType,
  );
  const seed: PipelineNewChatSeed = {
    ...(model !== undefined ? { model } : {}),
    ...(providerType !== undefined ? { providerType } : {}),
    ...(modelConfig ? { modelConfig } : {}),
    ...(settings.planMode !== undefined ? { planMode: settings.planMode } : {}),
    ...(settings.approvalMode !== undefined
      ? { approvalMode: settings.approvalMode }
      : {}),
    ...(selections ? { pluginSelections: selections } : {}),
    ...(interfaceMode !== undefined ? { interfaceMode } : {}),
  };
  return {
    ...(Object.keys(seed).length > 0 ? { newChatSeed: seed } : {}),
    ...(selections ? { selections } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

async function automationPackageOverlay(
  caller: PipelineHostActionCaller,
  target: SendTarget,
): Promise<PipelinePackageCapabilityOverlay | undefined> {
  if (target.chatId !== undefined) return undefined;
  const [{ ownedPipelineSendPackageOverlay }, { runSendPackageOverlay }] =
    await Promise.all([
      import('../automations/owned-pipeline-package'),
      import('./run-send-package-overlay'),
    ]);
  try {
    return (
      (await ownedPipelineSendPackageOverlay(caller)) ??
      (await runSendPackageOverlay(caller))
    );
  } catch (error) {
    throw new PipelineHostRefusal('target_not_ready', messageOf(error));
  }
}

async function automationRunDispatch(
  caller: PipelineHostActionCaller,
  target: SendTarget,
): Promise<{
  automationDispatch?: ChatSendAutomationDispatch;
}> {
  const { initiator } = caller;
  if (initiator?.kind !== 'automation') return {};
  const packageOverlay = await automationPackageOverlay(caller, target);
  const {
    ownedPipelineSendArtifactRepublishAutomationId,
    ownedPipelineSendSharedConnectionWrites,
  } = await import('../automations/owned-pipeline-writes');
  const sharedConnectionWrites =
    await ownedPipelineSendSharedConnectionWrites(caller);
  const artifactRepublishAutomationId =
    await ownedPipelineSendArtifactRepublishAutomationId(caller);
  return {
    automationDispatch: {
      version: 1,
      automationName: initiator.automationName || initiator.automationId,
      presentation: initiator.background ? 'background' : 'foreground',
      executionContext: caller.executionContext ?? 'personal',
      ...(packageOverlay ? { packageOverlay } : {}),
      ...(sharedConnectionWrites ? { sharedConnectionWrites } : {}),
      ...(artifactRepublishAutomationId
        ? { artifactRepublishAutomationId }
        : {}),
    },
  };
}

function withGateOutput(
  inputs: ResolvedSendAgentMessageInputs,
  caller: PipelineHostActionCaller,
): ResolvedSendAgentMessageInputs {
  const { initiator } = caller;
  if (
    initiator?.kind !== 'automation' ||
    initiator.ifCommandOutput === undefined
  )
    return inputs;
  const output = initiator.ifCommandOutput;
  const mapped = mapConfiguredPromptText(
    inputs.text,
    inputs.textReferences,
    (text) => interpolateAutomationIfCommandOutput(text, output),
  );
  return {
    ...inputs,
    text: mapped.prompt,
    ...(mapped.promptReferences !== undefined
      ? { textReferences: mapped.promptReferences }
      : {}),
  };
}

async function containAttachmentPaths(
  target: SendTarget,
  paths: readonly string[],
): Promise<string[]> {
  if (paths.length === 0) return [];
  const { resolveAgentAttachmentsDir } =
    await import('../lib/agent-attachments');
  const folder = resolveAgentAttachmentsDir(
    target.tabsProjectId,
    target.taskId,
  );
  const { guardBotEntry } = await import('../bots/bot-entry-guard');
  await guardBotEntry(target.tabsProjectId, [folder]);
  let root: string;
  try {
    root = await realpath(folder);
  } catch {
    throw validation(ATTACHMENT_PATHS_MESSAGE);
  }
  for (const value of paths) {
    if (!path.isAbsolute(value) || value.split(/[\\/]/).includes('..')) {
      throw validation(ATTACHMENT_PATHS_MESSAGE);
    }
    let real: string;
    let isFile = false;
    try {
      real = await realpath(value);
      isFile = (await stat(real)).isFile();
    } catch {
      throw validation(ATTACHMENT_PATHS_MESSAGE);
    }
    const relative = path.relative(root, real);
    if (
      !isFile ||
      relative === '' ||
      path.isAbsolute(relative) ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`)
    ) {
      throw validation(ATTACHMENT_PATHS_MESSAGE);
    }
  }
  return [...paths];
}

const ATTACHMENT_MISSING_MESSAGE = `${LABEL} "attachments" names a file that can't be found in the step's working folder`;

const ATTACHMENT_MOVED_MESSAGE = `${LABEL} "attachments" must name a file inside the step's working folder`;

export async function unmovedAttachments(
  paths: readonly string[],
  resuming: boolean,
): Promise<string[]> {
  for (const value of paths) {
    let real: string;
    try {
      real = await realpath(value);
    } catch {
      if (resuming) continue;
      throw validation(ATTACHMENT_MISSING_MESSAGE);
    }
    if (real !== value) throw validation(ATTACHMENT_MOVED_MESSAGE);
  }
  return [...paths];
}

function hasPluginReference(inputs: ResolvedSendAgentMessageInputs): boolean {
  return (
    inputs.textReferences?.some((reference) => reference.kind === 'plugin') ??
    false
  );
}

async function resolvePromptText(
  inputs: ResolvedSendAgentMessageInputs,
  workspace: { projectId: string; worktreeId: string },
  runtime: {
    providerType?: AgentProviderType;
    executionHarness?: ModelHarness;
    selectedRepoId?: string;
  },
): Promise<{
  text: string;
  fileReferences?: FileReference[];
  referencedPluginSelections?: ChatTabPluginSelections;
}> {
  if (!inputs.textReferences?.length) return { text: inputs.text };
  const { resolveConfiguredPrompt } =
    await import('../lib/configured-prompt-resolution');
  try {
    const resolved = await resolveConfiguredPrompt({
      ...workspace,
      ...runtime,
      prompt: inputs.text,
      promptReferences: inputs.textReferences,
    });
    return {
      text: resolved.prompt,
      ...(resolved.fileReferences
        ? { fileReferences: resolved.fileReferences }
        : {}),
      ...(resolved.referencedPluginSelections
        ? { referencedPluginSelections: resolved.referencedPluginSelections }
        : {}),
    };
  } catch (error) {
    logMainProcessWarn(`[pipeline-host] ${LABEL} references unresolved`, {
      errorType: errorType(error),
    });
    throw validation(
      `${LABEL} "text_references" names a file or plugin that isn't available`,
    );
  }
}

function grantedSeed(
  inputs: ResolvedSendAgentMessageInputs,
  target: SendTarget,
  seed: PipelineNewChatSeed | undefined,
  grant: PipelineNativeGrant | undefined,
): PipelineNativeGrantSeed | undefined {
  const { settings } = inputs;
  if (
    grant === undefined ||
    seed === undefined ||
    target.chatId !== undefined ||
    inputs.textReferences?.some((reference) => reference.kind === 'plugin') ||
    !sameNativeGrantAuthority(
      {
        ...(settings.approvalMode !== undefined
          ? { approvalMode: settings.approvalMode }
          : {}),
        ...(settings.plugins !== undefined
          ? { plugins: settings.plugins }
          : {}),
        ...(target.kind === 'bot' && settings.model !== undefined
          ? { model: settings.model }
          : {}),
        ...(settings.pluginSelections !== undefined
          ? { pluginSelections: settings.pluginSelections }
          : {}),
      },
      grant,
    )
  )
    return undefined;
  const covered: PipelineNativeGrantSeed = {
    ...(seed.approvalMode !== undefined
      ? { approvalMode: seed.approvalMode }
      : {}),
    ...(seed.pluginSelections !== undefined
      ? { pluginSelections: seed.pluginSelections }
      : {}),
    ...(target.kind === 'bot' && seed.model !== undefined
      ? { model: seed.model }
      : {}),
  };
  return Object.keys(covered).length > 0 ? covered : undefined;
}

async function resolveSend(
  inputs: ResolvedSendAgentMessageInputs,
  caller: PipelineHostActionCaller,
  target: SendTarget,
  source: PipelineSenderSource,
  agentOriginated: boolean,
  grant: PipelineNativeGrant | undefined,
  resuming = false,
): Promise<ResolvedSend> {
  const { settings } = inputs;
  if (
    agentOriginated &&
    target.chatId !== undefined &&
    SEND_AGENT_MESSAGE_AUTHORITY_INPUTS.some((input) =>
      AUTHORITY_SETTINGS[input](settings),
    )
  ) {
    throw new PipelineHostRefusal(
      'authorization_conflict',
      AGENT_AUTHORITY_MESSAGE,
    );
  }
  if (agentOriginated && inputs.fileReferences !== undefined) {
    throw new PipelineHostRefusal(
      'authorization_conflict',
      AGENT_FILE_REFERENCES_MESSAGE,
    );
  }
  const attachmentPaths =
    inputs.attachmentPaths !== undefined
      ? await containAttachmentPaths(target, inputs.attachmentPaths)
      : inputs.attachments
        ? await unmovedAttachments(inputs.attachments, resuming)
        : undefined;
  const workspace =
    target.kind === 'project'
      ? { projectId: target.id, worktreeId: target.taskId }
      : target.id === APP_ADVISOR_BOT_ID
        ? {
            projectId: APP_ADVISOR_PROJECT_ID,
            worktreeId: APP_ADVISOR_WORKTREE_ID,
          }
        : { projectId: target.tabsProjectId, worktreeId: target.taskId };
  const automation = caller.initiator?.kind === 'automation';
  let prompt: Awaited<ReturnType<typeof resolvePromptText>>;
  let resolvedSettings: ResolvedSettings;
  let accountSelections: () => Promise<ChatTabPluginSelections | undefined>;
  if (target.chatId !== undefined) {
    const { workflowBotChatRead } =
      await import('../agent-messaging/workflow-bot-chat-read');
    const read = target.kind === 'bot' ? workflowBotChatRead(source) : {};
    const existing = await resolveExistingChatOverride(
      target,
      target.chatId,
      settings,
      automation,
      read,
    );
    prompt = await resolvePromptText(
      inputs,
      workspace,
      existingChatRuntime(existing),
    );
    resolvedSettings = await finishExistingChat(
      target,
      target.chatId,
      existing,
      prompt.referencedPluginSelections,
      read,
    );
    const chatId = target.chatId;
    const chatSelections =
      resolvedSettings.selections ?? existing.tab.pluginSelections;
    accountSelections = async (): Promise<
      ChatTabPluginSelections | undefined
    > => {
      const { resolveBackgroundChatPluginSelections } =
        await import('../plugins/global-plugin-overlay');
      return resolveBackgroundChatPluginSelections(chatSelections, {
        projectId: target.tabsProjectId,
        worktreeId: target.taskId,
        chatId,
        accountResolution: 'unattended',
      });
    };
  } else {
    const named = await resolveNewChatModel(
      settings,
      target,
      source,
      automation,
    );
    const defaults =
      named.providerType === undefined &&
      (hasPluginReference(inputs) ||
        (automation &&
          (settings.interfaceMode !== undefined ||
            settings.speed === 'ultrafast')))
        ? await resolveDefaultRuntime(target, source, automation)
        : undefined;
    const runtime = named.providerType !== undefined ? named : defaults;
    prompt = await resolvePromptText(inputs, workspace, {
      ...(runtime?.providerType !== undefined
        ? { providerType: runtime.providerType }
        : {}),
      ...(runtime?.executionHarness !== undefined
        ? { executionHarness: runtime.executionHarness }
        : {}),
    });
    resolvedSettings = await resolveNewChat(
      await withAutomationThinking(
        named.model !== undefined
          ? { ...settings, model: named.model }
          : settings,
        caller,
        target,
      ),
      named,
      defaults,
      automation,
      prompt.referencedPluginSelections,
      await automationPluginDefaults(caller, target),
    );
    const newChatSelections = resolvedSettings.selections;
    const projectId = target.kind === 'project' ? target.id : undefined;
    accountSelections = async (): Promise<
      ChatTabPluginSelections | undefined
    > => {
      if (projectId === undefined) return newChatSelections;
      const [
        { readAutomationProjectDefaults },
        { resolveAutomationPromptPlugins },
      ] = await Promise.all([
        import('../plugins/global-plugin-overlay'),
        import('../agent-messaging/turn-override'),
      ]);
      const inherited = await readAutomationProjectDefaults(projectId).catch(
        () => undefined,
      );
      return resolveAutomationPromptPlugins(
        inherited,
        undefined,
        newChatSelections,
      );
    };
  }

  const nativeGrant = grantedSeed(
    inputs,
    target,
    resolvedSettings.newChatSeed,
    grant,
  );
  const { selections, model } = resolvedSettings;
  const hasSelections =
    selections !== undefined && hasAnySelections(selections);
  if (hasSelections || model?.startsWith(AGENT_MODEL_PREFIX)) {
    const { authorizeBackgroundExecution } =
      await import('../services/background-execution-context');
    const decision = await authorizeBackgroundExecution(
      caller.executionContext,
      [
        {
          owner: undefined,
          requiresHostAuthorization: true,
          capabilities: {
            ...(hasSelections ? { selections } : {}),
            ...(model !== undefined ? { model } : {}),
          },
        },
      ],
      workspace,
    );
    if (!decision.allow) {
      throw new PipelineHostRefusal(
        'authorization_conflict',
        "This pipeline's owner can't use the requested plugins or Agent.",
      );
    }
  }
  if (automation) {
    const { assertAutomationAccountsReady } =
      await import('../automations/automation-account-preflight');
    try {
      await assertAutomationAccountsReady(await accountSelections(), {
        automationName:
          (caller.initiator?.kind === 'automation'
            ? caller.initiator.automationName
            : undefined) ||
          caller.pipelineName ||
          'A workflow',
        ...(target.kind === 'project' && target.taskId !== undefined
          ? { scope: { projectId: target.id, worktreeId: target.taskId } }
          : {}),
        target: {
          projectId: target.tabsProjectId,
          worktreeId: target.taskId,
          ...(target.chatId !== undefined ? { chatId: target.chatId } : {}),
        },
      });
    } catch (error) {
      throw new PipelineHostRefusal('target_not_ready', messageOf(error));
    }
  } else if (!resuming) {
    const { assertWorkflowStepAccountsReady } =
      await import('../automations/automation-account-preflight');
    try {
      await assertWorkflowStepAccountsReady(settings.pluginSelections);
    } catch (error) {
      throw new PipelineHostRefusal('target_not_ready', messageOf(error));
    }
  }

  const fileReferences = prompt.fileReferences ?? inputs.fileReferences;
  const composition = {
    ...(fileReferences?.length ? { fileReferences } : {}),
    ...(attachmentPaths?.length ? { attachmentPaths } : {}),
    ...(inputs.attachmentPromptContexts?.length
      ? { attachmentPromptContexts: inputs.attachmentPromptContexts }
      : {}),
    ...(inputs.inputMode !== undefined ? { inputMode: inputs.inputMode } : {}),
  };
  return {
    text: prompt.text,
    ...(Object.keys(composition).length > 0 ? { composition } : {}),
    ...(inputs.replaceEmptyChat === true && automation
      ? { reuseStarterChat: true }
      : {}),
    ...(inputs.newChat === true ? { newChat: true } : {}),
    ...(await automationRunDispatch(caller, target)),
    ...(resolvedSettings.turnOverride
      ? { turnOverride: resolvedSettings.turnOverride }
      : {}),
    ...(resolvedSettings.newChatSeed
      ? { newChatSeed: resolvedSettings.newChatSeed }
      : {}),
    ...(nativeGrant ? { nativeGrant } : {}),
  };
}

interface Acceptance {
  chatId: string;
  chatCreated: boolean;
  input: AcceptedInput;
}

function assertAddressed(
  target: SendTarget,
  address: { taskId: string; projectId?: string; botId?: string },
): void {
  const addressed =
    target.kind === 'project' ? address.projectId : address.botId;
  if (addressed !== target.id || address.taskId !== target.taskId) {
    logMainProcessError(`[pipeline-host] ${LABEL} sent elsewhere`, {
      expected: { id: target.id, taskId: target.taskId },
      actual: {
        projectId: address.projectId,
        botId: address.botId,
        taskId: address.taskId,
      },
    });
    throw new Error(`${LABEL} sent to a chat other than the one it planned`);
  }
}

function sendOutcome(
  target: SendTarget,
  record: SendJournalRecord,
  acceptance: Acceptance,
  state: PipelineChatSendRecord['state'],
  steerUnavailable?: SendAgentMessageSteerUnavailableReason,
): { outputs: Record<string, string>; chatSend: PipelineChatSendRecord } {
  const { input, chatId } = acceptance;
  const chatSend: PipelineChatSendRecord = {
    version: 1,
    address:
      target.kind === 'project'
        ? {
            kind: 'project',
            projectId: target.id,
            taskId: target.taskId,
            chatId,
          }
        : { kind: 'bot', botId: target.id, taskId: target.taskId, chatId },
    userMessageId: record.ids.userMessageId,
    ...(input.queuedMessageId !== undefined
      ? { queuedMessageId: input.queuedMessageId }
      : {}),
    state,
    chatCreated: acceptance.chatCreated,
    acceptedAt: input.acceptedAt,
    ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
  };
  const outputs = {
    ...target.baseOutputs,
    chat_id: chatId,
    state,
    chat_created: String(acceptance.chatCreated),
    message_id: input.messageId ?? record.ids.userMessageId,
    queued_message_id: input.queuedMessageId ?? '',
    turn_id: input.turnId ?? '',
    accepted_at: input.acceptedAt,
    steer_unavailable_reason: steerUnavailable ?? '',
  };
  return { outputs, chatSend };
}

function success(
  target: SendTarget,
  record: SendJournalRecord,
  acceptance: Acceptance,
  state: PipelineChatSendRecord['state'],
  steerUnavailable?: SendAgentMessageSteerUnavailableReason,
): PipelineHostActionResult {
  return {
    status: 'success',
    ...sendOutcome(target, record, acceptance, state, steerUnavailable),
  };
}

function readResponse(response: unknown, what: string): PortResponse {
  const parsed = portResponseSchema.safeParse(response);
  if (!parsed.success) {
    throw new Error(`${LABEL} got an unreadable ${what} result`);
  }
  return parsed.data;
}

function parsedResult<T>(
  schema: z.ZodType<T>,
  result: unknown,
  what: string,
): T {
  const parsed = schema.safeParse(result);
  if (!parsed.success) {
    throw new Error(`${LABEL} got an unreadable ${what} receipt`);
  }
  return parsed.data;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function defaultHasTranscriptMessage(
  scope: { projectId: string; worktreeId: string },
  chatId: string,
  messageId: string,
): Promise<boolean> {
  const { isWorktreeChatMessageCommitted } =
    await import('../services/chat-service');
  return isWorktreeChatMessageCommitted({ ...scope, chatId }, messageId);
}

interface Settled {
  result?: PipelineHostActionResult;
  queued?: {
    outputs: Record<string, string>;
    chatSend: PipelineChatSendRecord;
  };
}

async function finalize(
  artifactsDir: string,
  record: SendJournalRecord,
  settled: Settled,
  result: PipelineHostActionResult,
): Promise<PipelineHostActionResult> {
  if (
    result.chatSend !== undefined &&
    parsePipelineChatSendRecord(result.chatSend) === undefined
  ) {
    throw new Error(`${LABEL} built an invalid send record`);
  }
  settled.result = result;
  record.phase = 'done';
  record.result = result;
  try {
    await writeSendJournal(artifactsDir, record);
  } catch (error) {
    logMainProcessWarn(`[pipeline-host] ${LABEL} could not record its result`, {
      errorType: errorType(error),
    });
  }
  return result;
}

function recordedChatOutputs(
  record: SendJournalRecord,
): Record<string, string> {
  return record.chatId !== undefined
    ? {
        chat_id: record.chatId,
        chat_created: String(record.chatCreated ?? false),
      }
    : {};
}

function settlePrimaryTab(
  target: SendTarget,
  read: Awaited<ReturnType<typeof readSendJournal>>,
): void {
  const journaled = read.kind === 'present' ? read.record : undefined;
  const reuseChatId = journaled
    ? journaled.ids.createTabCommandId === undefined
      ? journaled.chatId
      : undefined
    : target.primaryTab?.kind === 'reuse'
      ? target.primaryTab.chatId
      : undefined;
  if (reuseChatId !== undefined) {
    target.chatId = reuseChatId;
    target.baseOutputs = { ...target.baseOutputs, chat_id: reuseChatId };
  } else {
    target.primaryScopeTab = true;
  }
}

function withPrimaryTurnSettings(
  inputs: ResolvedSendAgentMessageInputs,
): ResolvedSendAgentMessageInputs {
  const { plugins, pluginSelections } = inputs.settings;
  return {
    ...inputs,
    settings: {
      ...(plugins !== undefined ? { plugins } : {}),
      ...(pluginSelections !== undefined ? { pluginSelections } : {}),
    },
  };
}

function newRecord(
  caller: PipelineHostActionCaller,
  fingerprint: string,
  target: SendTarget,
): SendJournalRecord {
  const creating = target.chatId === undefined;
  return {
    version: 1,
    idempotencyKey: caller.idempotencyKey,
    fingerprint,
    phase: creating ? 'creating' : 'sending',
    ids: {
      commandId: randomUUID(),
      userMessageId: randomUUID(),
      ...(creating
        ? { tabId: randomUUID(), createTabCommandId: randomUUID() }
        : {}),
      steerCommandId: randomUUID(),
    },
    ...(target.chatId !== undefined
      ? { chatId: target.chatId, chatCreated: false }
      : {}),
  };
}

type SendOutcome =
  | { kind: 'accepted'; acceptance: Acceptance }
  | {
      kind: 'refused';
      result: PipelineHostActionResult;
      transient: boolean;
      unsure?: true;
    };

const TRANSIENT_REFUSALS: ReadonlySet<string> = new Set([
  'owner_context_unavailable',
  'stale_ui_state',
  'in_progress',
]);

function refused(target: SendTarget, error: PortError): SendOutcome {
  return {
    kind: 'refused',
    result: mapRefusal(target, error),
    transient: TRANSIENT_REFUSALS.has(error.code),
    ...(UNSURE_REFUSALS.has(error.code) && { unsure: true as const }),
  };
}

const UNSURE_REFUSALS: ReadonlySet<string> = new Set([
  'in_progress',
  'idempotency_conflict',
]);

const OUT_OF_CREDITS_MESSAGE =
  "Couldn't send this message because it ran out of credits.";

async function dispatchSend(
  target: SendTarget,
  record: SendJournalRecord,
  resolved: ResolvedSend,
  source: PipelineSenderSource,
  deps: SendAgentMessageHostDeps,
  artifactsDir: string,
  hostCaller: PipelineHostActionCaller,
): Promise<SendOutcome> {
  const { SendCreditsRefusedError, takeSendCreditsRefusal } =
    await import('../lib/send-billing-refusal');
  const outOfCredits = (): SendOutcome | undefined => {
    const credits = takeSendCreditsRefusal(record.ids.userMessageId);
    return credits === undefined
      ? undefined
      : refusedForCredits(target, credits);
  };
  let sent: SendOutcome;
  try {
    sent = await dispatchSendUnchecked(
      target,
      record,
      resolved,
      source,
      deps,
      artifactsDir,
      hostCaller,
    );
  } catch (error) {
    if (error instanceof SendCreditsRefusedError) {
      takeSendCreditsRefusal(record.ids.userMessageId);
      return refusedForCredits(target, error.credits);
    }
    throw error;
  }
  return sent.kind === 'refused' ? (outOfCredits() ?? sent) : sent;
}

function refusedForCredits(
  target: SendTarget,
  credits: ConcreteModelCreditsRefusal,
): SendOutcome {
  const { billingOwner, signInProvider } = credits;
  return {
    kind: 'refused',
    result: {
      status: 'failure',
      failureReason: 'no_credits',
      error: OUT_OF_CREDITS_MESSAGE,
      outputs: { ...target.baseOutputs },
      creditsRefusal: {
        billingOwner:
          billingOwner === undefined
            ? ''
            : serializeWorkspaceContext(billingOwner),
        ...(signInProvider === undefined ? {} : { signInProvider }),
      },
    },
    transient: false,
  };
}

async function dispatchSendUnchecked(
  target: SendTarget,
  record: SendJournalRecord,
  resolved: ResolvedSend,
  source: PipelineSenderSource,
  deps: SendAgentMessageHostDeps,
  artifactsDir: string,
  hostCaller: PipelineHostActionCaller,
): Promise<SendOutcome> {
  const dispatch = deps.dispatch ?? dispatchPipelineProjectBotAction;
  const caller = { kind: 'pipeline' as const, source };
  const composition = resolved.composition
    ? { composition: resolved.composition }
    : {};
  const { ids } = record;
  if (target.chatId === undefined) {
    const response = readResponse(
      await dispatch(
        target.kind === 'project'
          ? {
              type: 'projects.create_task_chat',
              projectId: target.id,
              taskId: target.taskId,
              initialMessage: resolved.text,
            }
          : {
              type: 'bots.create_task_chat',
              botId: target.id,
              taskId: target.taskId,
              initialMessage: resolved.text,
            },
        caller,
        {
          ...composition,
          ...(resolved.newChatSeed
            ? { newChatSeed: resolved.newChatSeed }
            : {}),
          ...(resolved.nativeGrant
            ? { nativeGrant: resolved.nativeGrant }
            : {}),
          ...(target.primaryScopeTab
            ? { primaryScopeTab: true }
            : resolved.reuseStarterChat
              ? { reuseStarterChat: true }
              : {}),
          ...(resolved.newChat ? { newChat: true } : {}),
          ...(resolved.automationDispatch
            ? { automationDispatch: resolved.automationDispatch }
            : {}),
          fixedIds: {
            commandId: ids.commandId,
            userMessageId: ids.userMessageId,
            ...(ids.tabId !== undefined ? { tabId: ids.tabId } : {}),
            ...(ids.reusedTab ? { reusedTab: ids.reusedTab } : {}),
            ...(ids.createTabCommandId !== undefined
              ? { createTabCommandId: ids.createTabCommandId }
              : {}),
          },
          onChatResolved: async ({ chatId, created }) => {
            record.ids.tabId = chatId;
            if (created) delete record.ids.reusedTab;
            else record.ids.reusedTab = true;
            record.chatId = chatId;
            record.chatCreated = created;
            record.phase = 'sending';
            await writeSendJournal(artifactsDir, record);
            if (target.primaryScopeTab)
              await (
                deps.rememberPrimaryTab ?? rememberAutomationPrimaryTabForStep
              )(hostCaller, chatId);
          },
        },
      ),
      'creation',
    );
    if (!response.ok) {
      return refused(target, response.error);
    }
    const receipt = parsedResult(
      creationReceiptSchema,
      response.result,
      'creation',
    );
    assertAddressed(target, receipt.address);
    if (!receipt.input) {
      throw new Error(`${LABEL} created a chat without sending its message`);
    }
    return {
      kind: 'accepted',
      acceptance: {
        chatId: receipt.address.chatId,
        chatCreated: receipt.chatCreated,
        input: receipt.input,
      },
    };
  }
  const chatId = target.chatId;
  const response = readResponse(
    await dispatch(
      target.kind === 'project'
        ? {
            type: 'projects.send_message',
            projectId: target.id,
            taskId: target.taskId,
            chatId,
            text: resolved.text,
            ...(target.workspaceType !== 'cowork'
              ? { queueForSetup: true }
              : {}),
          }
        : {
            type: 'bots.send_message',
            botId: target.id,
            taskId: target.taskId,
            chatId,
            text: resolved.text,
          },
      caller,
      {
        ...composition,
        ...(resolved.turnOverride
          ? { turnOverride: resolved.turnOverride }
          : {}),
        ...(resolved.automationDispatch
          ? { automationDispatch: resolved.automationDispatch }
          : {}),
        fixedIds: {
          commandId: ids.commandId,
          userMessageId: ids.userMessageId,
        },
      },
    ),
    'send',
  );
  if (!response.ok) {
    return refused(target, response.error);
  }
  const input = parsedResult(
    acceptedInputReceiptSchema,
    response.result,
    'send',
  );
  assertAddressed(target, input.address);
  return {
    kind: 'accepted',
    acceptance: { chatId, chatCreated: false, input },
  };
}

interface SteerOutcome {
  result: PipelineHostActionResult;
  transient?: boolean;
}

async function steerQueued(
  target: SendTarget,
  record: SendJournalRecord,
  acceptance: Acceptance,
  queuedMessageId: string,
  source: PipelineSenderSource,
  deps: SendAgentMessageHostDeps,
  artifactsDir: string,
): Promise<SteerOutcome> {
  record.queuedMessageId = queuedMessageId;
  record.phase = 'steering';
  try {
    await writeSendJournal(artifactsDir, record);
  } catch (error) {
    logMainProcessWarn(
      `[pipeline-host] ${LABEL} could not record its queued message`,
      { errorType: errorType(error) },
    );
  }
  const dispatch = deps.dispatch ?? dispatchPipelineProjectBotAction;
  const steer = readResponse(
    await dispatch(
      {
        type: 'projects.steer_queued_message',
        projectId: target.id,
        taskId: target.taskId,
        chatId: acceptance.chatId,
        queuedMessageId,
      },
      { kind: 'pipeline', source },
      {
        fixedIds: {
          commandId: record.ids.commandId,
          userMessageId: record.ids.userMessageId,
          steerCommandId: record.ids.steerCommandId,
        },
      },
    ),
    'steer',
  );
  if (steer.ok) {
    parsedResult(steeredReceiptSchema, steer.result, 'steer');
    return { result: success(target, record, acceptance, 'steered') };
  }
  if (steer.error.code === 'missing_capability') {
    return {
      result: success(
        target,
        record,
        acceptance,
        'queued',
        'missing_capability',
      ),
    };
  }
  if (
    steer.error.code === 'not_found' ||
    steer.error.code === 'agent_origin_unavailable' ||
    steer.error.code === 'owner_context_unavailable'
  ) {
    const hasMessage = deps.hasTranscriptMessage ?? defaultHasTranscriptMessage;
    const scope = {
      projectId: target.tabsProjectId,
      worktreeId: target.taskId,
    };
    const lookup = (): Promise<boolean> =>
      hasMessage(scope, acceptance.chatId, record.ids.userMessageId);
    let delivered = await lookup();
    if (!delivered) {
      await delay(deps.transcriptRecheckMs ?? TRANSCRIPT_RECHECK_MS);
      delivered = await lookup();
    }
    if (delivered) {
      return { result: success(target, record, acceptance, 'sent') };
    }
  }
  const { outputs, chatSend } = sendOutcome(
    target,
    record,
    acceptance,
    'queued',
  );
  if (steer.error.code === 'not_found') {
    return {
      result: failure(
        target,
        'not_found',
        `The queued message isn't waiting in chat \`${acceptance.chatId}\` anymore`,
        outputs,
        chatSend,
      ),
    };
  }
  return {
    result: mapRefusal(target, steer.error, outputs, chatSend),
    transient: TRANSIENT_REFUSALS.has(steer.error.code),
  };
}

interface SendProgress {
  target?: SendTarget;
  record?: SendJournalRecord;
  mayHoldEarlier?: boolean;
  sending?: Promise<unknown>;
  unsent?: boolean;
}

function mayHoldEarlier(
  read: Awaited<ReturnType<typeof readSendJournal>>,
): boolean {
  return (
    read.kind !== 'absent' &&
    !(read.kind === 'present' && read.record.unsent === true)
  );
}

function undeliveredOutputs(
  unsent: boolean,
  record: SendJournalRecord | undefined,
): Record<string, string> {
  return unsent
    ? { state: 'not_sent' }
    : {
        state: 'unconfirmed',
        ...(record && { message_id: record.ids.userMessageId }),
      };
}

function savedWithoutTurn(
  target: SendTarget,
  record: SendJournalRecord,
  error: MessageSavedWithoutTurnError,
): PipelineHostActionResult {
  const chatId = target.chatId ?? record.chatId;
  if (chatId === undefined) throw error;
  const { outputs, chatSend } = sendOutcome(
    target,
    record,
    {
      chatId,
      chatCreated: record.chatCreated ?? false,
      input: {
        address:
          target.kind === 'project'
            ? { projectId: target.id, taskId: target.taskId, chatId }
            : { botId: target.id, taskId: target.taskId, chatId },
        acceptedAt: error.acceptedAt,
        disposition: 'started',
        messageId: record.ids.userMessageId,
        watcherReceipts: [],
      },
    },
    'sent',
  );
  return failure(target, 'target_not_ready', error.message, outputs, chatSend);
}

async function keepUnsent(
  artifactsDir: string,
  record: SendJournalRecord,
): Promise<void> {
  record.unsent = true;
  await writeSendJournal(artifactsDir, record).catch((error: unknown) =>
    logMainProcessWarn(
      `[pipeline-host] ${LABEL} could not record that nothing was sent`,
      { errorType: errorType(error) },
    ),
  );
}

async function runOperation(
  inputs: ResolvedSendAgentMessageInputs,
  caller: PipelineHostActionCaller,
  deps: SendAgentMessageHostDeps,
  signal: AbortSignal,
  controls: PipelineHostActionControls,
  fingerprint: string,
  grant: PipelineNativeGrant | undefined,
): Promise<PipelineHostActionResult> {
  const progress: SendProgress = {};
  try {
    return await sendOnce(
      inputs,
      caller,
      deps,
      signal,
      controls,
      fingerprint,
      grant,
      progress,
    );
  } catch (error) {
    if (signal.aborted || caller.initiator?.kind !== 'automation') throw error;
    const { target, record, sending } = progress;
    const earlier =
      progress.mayHoldEarlier ??
      (await readSendJournal(controls.artifactsDir, caller.idempotencyKey).then(
        mayHoldEarlier,
        () => true,
      ));
    const { isUnsentRefusal } =
      await import('../agent-messaging/send-orchestration');
    const unsent = !earlier && (!sending || isUnsentRefusal(error));
    const refusal = error instanceof PipelineHostRefusal ? error : undefined;
    if (!refusal) logMainProcessError(`[pipeline-host] ${LABEL} failed`, error);
    return {
      status: 'failure',
      failureReason: refusal?.failureReason ?? 'target_not_ready',
      error: messageOf(error),
      outputs: {
        ...(target?.baseOutputs ?? emptySendAgentMessageOutputs()),
        ...(record && recordedChatOutputs(record)),
        ...undeliveredOutputs(unsent, record),
      },
    };
  }
}

async function sendOnce(
  inputs: ResolvedSendAgentMessageInputs,
  caller: PipelineHostActionCaller,
  deps: SendAgentMessageHostDeps,
  signal: AbortSignal,
  controls: PipelineHostActionControls,
  fingerprint: string,
  grant: PipelineNativeGrant | undefined,
  progress: SendProgress,
): Promise<PipelineHostActionResult> {
  const { artifactsDir } = controls;
  const trusted = pipelineTrustedCaller(caller);
  const source = senderSource(caller, trusted);
  const target = await resolveSendTarget(inputs, caller, deps, source);
  progress.target = target;

  const read = await readSendJournal(artifactsDir, caller.idempotencyKey);
  const earlier = mayHoldEarlier(read);
  progress.mayHoldEarlier = earlier;
  if (read.kind === 'corrupt') {
    throw new PipelineHostRefusal('target_not_ready', CHAT_UNREADABLE_MESSAGE);
  }
  if (read.kind === 'present') {
    if (read.record.fingerprint !== fingerprint) {
      throw new PipelineHostRefusal(
        'authorization_conflict',
        DIFFERENT_INPUTS_MESSAGE,
      );
    }
    if (read.record.phase === 'done') {
      if (read.record.result) return read.record.result;
      throw new PipelineHostRefusal(
        'target_not_ready',
        CHAT_UNREADABLE_MESSAGE,
      );
    }
  }
  if (target.primaryTab) settlePrimaryTab(target, read);
  if (
    target.primary &&
    read.kind === 'present' &&
    read.record.chatId !== undefined
  ) {
    target.chatId = read.record.chatId;
    target.baseOutputs = { ...target.baseOutputs, chat_id: read.record.chatId };
  }
  const record =
    read.kind === 'present'
      ? read.record
      : newRecord(caller, fingerprint, target);
  progress.record = record;

  const resolved = await resolveSend(
    withGateOutput(
      target.primary?.defaulted ? withPrimaryTurnSettings(inputs) : inputs,
      caller,
    ),
    caller,
    target,
    source,
    trusted.agentOrigin !== undefined,
    grant,
    read.kind === 'present' && read.record.phase !== 'creating',
  );

  const settled: Settled = {};
  controls.registerTimeoutFinalizer(async () => {
    if (progress.sending && !settled.result)
      await Promise.race([progress.sending, delay(TIMEOUT_SETTLE_MS)]);
    if (settled.result) return settled.result;
    const journaled = await readSendJournal(
      artifactsDir,
      caller.idempotencyKey,
    );
    if (journaled.kind === 'present' && journaled.record.result) {
      return journaled.record.result;
    }
    if (settled.queued) {
      const { outputs, chatSend } = settled.queued;
      return failure(
        target,
        'target_not_ready',
        STEER_TIMED_OUT_MESSAGE,
        outputs,
        chatSend,
      );
    }
    const unsent = progress.unsent ?? (!earlier && !progress.sending);
    return failure(
      target,
      'target_not_ready',
      unsent ? TIMED_OUT_UNSENT_MESSAGE : TIMED_OUT_MESSAGE,
      { ...recordedChatOutputs(record), ...undeliveredOutputs(unsent, record) },
    );
  });

  if (read.kind === 'absent' || record.unsent) {
    signal.throwIfAborted();
    delete record.unsent;
    await writeSendJournal(artifactsDir, record);
  }

  const creating = target.chatId === undefined;
  const sending = dispatchSend(
    target,
    record,
    resolved,
    source,
    deps,
    artifactsDir,
    caller,
  ).then(
    (outcome) => {
      if (outcome.kind === 'refused')
        progress.unsent =
          !earlier &&
          !outcome.unsure &&
          !(creating && record.chatId !== undefined);
      return outcome;
    },
    (error: unknown) => {
      if (error instanceof MessageSavedWithoutTurnError) return error;
      throw error;
    },
  );
  progress.sending = sending.catch(() => undefined);
  const sent = await sending;
  if (sent instanceof MessageSavedWithoutTurnError)
    return finalize(
      artifactsDir,
      record,
      settled,
      savedWithoutTurn(target, record, sent),
    );
  if (sent.kind === 'refused') {
    const unsent = progress.unsent === true;
    const result: PipelineHostActionResult = {
      ...sent.result,
      outputs: {
        ...sent.result.outputs,
        ...recordedChatOutputs(record),
        ...undeliveredOutputs(unsent, record),
      },
    };
    if (sent.transient || (unsent && signal.aborted)) {
      if (unsent) await keepUnsent(artifactsDir, record);
      return result;
    }
    return finalize(artifactsDir, record, settled, result);
  }
  const { acceptance } = sent;
  const { input } = acceptance;
  if (input.disposition === 'started') {
    return finalize(
      artifactsDir,
      record,
      settled,
      success(target, record, acceptance, 'sent'),
    );
  }
  if (inputs.mode === 'queue') {
    return finalize(
      artifactsDir,
      record,
      settled,
      success(target, record, acceptance, 'queued'),
    );
  }
  settled.queued = sendOutcome(target, record, acceptance, 'queued');
  let steered: SteerOutcome;
  try {
    steered = await steerQueued(
      target,
      record,
      acceptance,
      input.queuedMessageId,
      source,
      deps,
      artifactsDir,
    );
  } catch (error) {
    logMainProcessWarn(`[pipeline-host] ${LABEL} steer failed`, {
      errorType: errorType(error),
    });
    const { outputs, chatSend } = settled.queued;
    return failure(
      target,
      'target_not_ready',
      STEER_FAILED_MESSAGE,
      outputs,
      chatSend,
    );
  }
  if (steered.transient) return steered.result;
  return finalize(artifactsDir, record, settled, steered.result);
}

interface LiveOperation {
  fingerprint: string;
  result: Promise<PipelineHostActionResult>;
  shared: {
    finalizer?: () => Promise<PipelineHostActionResult | undefined>;
  };
}

const liveOperations = new Map<string, LiveOperation>();

export function runSendAgentMessageHostAction(
  inputs: ResolvedSendAgentMessageInputs,
  caller: PipelineHostActionCaller,
  deps: SendAgentMessageHostDeps,
  signal: AbortSignal,
  controls: PipelineHostActionControls | undefined,
): Promise<PipelineHostActionResult> {
  return runLiveSendStep(caller, signal, () =>
    runSendStep(inputs, caller, deps, signal, controls),
  );
}

async function runSendStep(
  inputs: ResolvedSendAgentMessageInputs,
  caller: PipelineHostActionCaller,
  deps: SendAgentMessageHostDeps,
  signal: AbortSignal,
  controls: PipelineHostActionControls | undefined,
): Promise<PipelineHostActionResult> {
  if (!controls) throw new Error(`${LABEL} needs host controls`);
  if (!caller.idempotencyKey) {
    throw new Error(`${LABEL} needs an idempotency key`);
  }
  if (signal.aborted) throw abortError();
  const key = caller.idempotencyKey;
  const grant =
    caller.agentOrigin !== undefined && caller.initiator?.kind === 'automation'
      ? await (deps.resolveNativeGrant ?? resolvePipelineNativeGrant)(caller)
      : undefined;
  if (signal.aborted) throw abortError();
  const fingerprint = createSendFingerprint({
    inputs,
    owner: caller.executionContext ?? 'personal',
    agentOrigin: caller.agentOrigin,
    ...(grant !== undefined ? { nativeGrant: grant } : {}),
  });
  let operation = liveOperations.get(key);
  if (operation && operation.fingerprint !== fingerprint) {
    throw new PipelineHostRefusal(
      'authorization_conflict',
      DIFFERENT_INPUTS_MESSAGE,
    );
  }
  if (operation) {
    const { shared } = operation;
    controls.registerTimeoutFinalizer(() =>
      shared.finalizer
        ? shared.finalizer()
        : Promise.reject(new Error(`${LABEL} hadn't planned its send yet`)),
    );
  } else {
    const shared: LiveOperation['shared'] = {};
    const operationControls: PipelineHostActionControls = {
      ...controls,
      registerTimeoutFinalizer: (finalize) => {
        shared.finalizer = finalize;
        controls.registerTimeoutFinalizer(finalize);
      },
    };
    const created: LiveOperation = {
      fingerprint,
      shared,
      result: runOperation(
        inputs,
        caller,
        deps,
        signal,
        operationControls,
        fingerprint,
        grant,
      ),
    };
    liveOperations.set(key, created);
    void created.result
      .catch(() => undefined)
      .finally(() => {
        if (liveOperations.get(key) === created) liveOperations.delete(key);
      });
    operation = created;
  }
  return waitOrAbort(operation.result, signal);
}
