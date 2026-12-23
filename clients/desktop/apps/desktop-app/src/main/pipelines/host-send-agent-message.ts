/**
 * Desktop main's `send-agent-message` host step.
 *
 * Sends one message to a project or Orchestrator chat through the admitted
 * send path (`dispatchPipelineProjectBotAction`): the same orchestrations,
 * owner checks, approval admission and sender attribution agents use. It can
 * create the chat, queue behind a running turn, steer into it, or wait for a
 * code task's setup, and it applies per-turn settings (D2). It never writes a
 * chat itself.
 *
 * No double sends. Every ID the send uses is chosen and journaled before the
 * first dispatch, and a created chat is journaled before its first message is
 * sent, so a resumed attempt dispatches again with the same IDs and the chat
 * answers with the original receipt. Once the first dispatch may start, the
 * operation runs to completion whatever its callers do. Concurrent calls with
 * one idempotency key share a live operation. A job retry is a new attempt (a
 * new key) and sends a new message.
 *
 * Message text, file paths, pipeline names and chat titles are user data:
 * never logged, never echoed in errors and never journaled.
 */
import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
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
import type { PipelineSenderSource } from '../agent-messaging/sender-context';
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

/** A resolved Bot target's ID; resolution only admits well-formed IDs. */
function botIdOf(id: string): BotId {
  if (!isBotId(id)) throw new Error('A Bot target holds a malformed Bot ID');
  return id;
}

const LABEL = 'send-agent-message';

/** How long decision C waits before it looks for the message a second time. */
const TRANSCRIPT_RECHECK_MS = 250;

export interface SendAgentMessageHostDeps {
  assertTargetOwner: PipelineHostOwnerCheck;
  /** Injected in tests; production reads the Labs gate and the Bot registry. */
  resolveBot?: Parameters<typeof resolveTask>[2];
  /** Injected in tests; defaults to `dispatchPipelineProjectBotAction`. */
  dispatch?: typeof dispatchPipelineProjectBotAction;
  /** Injected in tests; defaults to the chat-state service's transcript lookup. */
  hasTranscriptMessage?: (
    scope: { projectId: string; worktreeId: string },
    chatId: string,
    messageId: string,
  ) => Promise<boolean>;
  /** Injected in tests; the decision C re-check delay. */
  transcriptRecheckMs?: number;
  /** Injected in tests; defaults to the owned pipeline's verified grant. */
  resolveNativeGrant?: (
    caller: PipelineHostActionCaller,
  ) => Promise<PipelineNativeGrant | undefined>;
  /** Injected in tests; defaults to the automation's Primary tab rule (CAN-9022). */
  primaryTab?: typeof automationPrimaryTabForStep;
  /** Injected in tests; remembers the tab a run created for its automation. */
  rememberPrimaryTab?: typeof rememberAutomationPrimaryTabForStep;
}

/** The resolved target: where its tabs live, and how it is named. */
interface SendTarget {
  kind: 'project' | 'bot';
  /** The project or bot id. */
  id: string;
  taskId: string;
  /** Where the task's tabs and transcripts live. */
  tabsProjectId: string;
  workspaceType?: WorkspaceType;
  chatId?: string;
  /**
   * CAN-9022: the automation's own tab in the Orchestrator's Primary scope,
   * as resolved before the journal was read; `runOperation` settles it.
   */
  primaryTab?: AutomationPrimaryTab;
  /** CAN-9022: creates the automation's new tab beside the Primary. */
  primaryScopeTab?: true;
  /**
   * CAN-10645: `chatId` is the Bot's Primary, resolved from `primary` or from
   * `home` with no chat (`defaulted`). A resumed attempt keeps its journaled
   * chat instead.
   */
  primary?: { defaulted: boolean };
  /** Empty outputs with the target's ids set. */
  baseOutputs: Record<string, string>;
}

/** The port's response, read the way step 4 reads it. */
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

/** A port refusal as a typed failure; anything unmapped throws. */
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
      // Worded like a missing target, so an owner boundary reveals nothing.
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

/**
 * The target and the owner check, before any type-specific refusal, journal
 * read or dispatch. A cross-owner project reads like a missing one.
 */
async function resolveSendTarget(
  inputs: ResolvedSendAgentMessageInputs,
  caller: PipelineHostActionCaller,
  deps: SendAgentMessageHostDeps,
  source: PipelineSenderSource,
): Promise<SendTarget> {
  const requested = inputs.target;
  // CAN-9022: the Orchestrator entry step of an automation's own workflow
  // routed the run to the Primary scope; this run's tab is found or opened
  // there. Any other `home` target is refused as before.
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
    // An unreadable task is an error, never proof the chat is missing.
    // CAN-10128: route-following, so a daemon-served task reads the daemon.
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

/**
 * CAN-10645: a Bot send's chat by the agent action's rule
 * (`resolveBotPrimaryAddress`). `primary` with any admitted task names the
 * current Primary; `home` with no chat does too, so a routine posts into the
 * Primary instead of a new tab. Undefined keeps the requested address.
 */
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

/** The sender title's source: the execution's trusted fields, never step inputs. */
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
  // The runner sends a plugin collection as its selections.
  plugin_collection_id: (settings) => settings.pluginSelections !== undefined,
};

/**
 * The turn's model config. A `speed` sets both fields, as a stored speed does;
 * on a provider without Codex speeds it is Regular, as the native send
 * resolves it. An existing chat's override resolves the provider itself.
 */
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

/** What main resolves from the request before anything is sent. */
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
  /** `replace_empty_chat` in a run an automation started. */
  reuseStarterChat?: true;
  /** `new_chat`: never the task's empty chat. */
  newChat?: true;
  /** The banner, usage source and presentation of a run an automation started. */
  automationDispatch?: ChatSendAutomationDispatch;
  /** The seed settings the run's native grant covers (CAN-5479). */
  nativeGrant?: PipelineNativeGrantSeed;
}

interface ResolvedSettings {
  turnOverride?: ChatSendTurnOverride;
  newChatSeed?: PipelineNewChatSeed;
  /** What the owner must be allowed to use. */
  selections?: ChatTabPluginSelections;
  model?: string;
}

/** An existing chat's settings and the override the request resolves to. */
interface ExistingChatOverride {
  tab: ExistingTabDispatchOptions;
  override: ChatSendTurnOverride;
}

/**
 * An existing chat's per-turn override, before the prompt's references bind
 * against the runtime it selects; refusals are worded for automations, so
 * they read as validation.
 */
async function resolveExistingChatOverride(
  target: SendTarget,
  chatId: string,
  settings: SendAgentMessageSettings,
  unattended: boolean,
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

/**
 * CAN-10128: a daemon-served chat's settings refusal as a typed not-ready
 * refusal; undefined for any other error.
 */
async function settingsUnservedRefusal(
  error: unknown,
): Promise<PipelineHostRefusal | undefined> {
  const { TaskChatSettingsUnservedError } =
    await import('../project-discovery/runtime-state');
  return error instanceof TaskChatSettingsUnservedError
    ? new PipelineHostRefusal('target_not_ready', error.message)
    : undefined;
}

/** The runtime an existing chat's turn runs on, for its prompt's references. */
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

/**
 * The override with the prompt's plugins joined after it, as the native
 * session send joins them; then a terminal chat refuses settings it would not
 * apply. The port commits the override before delivery, so this must run
 * first (CAN-4549 parity).
 */
async function finishExistingChat(
  target: SendTarget,
  chatId: string,
  { tab, override: resolved }: ExistingChatOverride,
  referencedPluginSelections: ChatTabPluginSelections | undefined,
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
    );
  } catch (error) {
    throw (
      (await settingsUnservedRefusal(error)) ?? validation(messageOf(error))
    );
  }
  return {
    // An empty override (`{ version: 1 }`) leaves the chat's own settings.
    ...(Object.keys(override).some((key) => key !== 'version')
      ? { turnOverride: override }
      : {}),
    ...(override.pluginSelections
      ? { selections: override.pluginSelections }
      : {}),
    ...(override.model !== undefined ? { model: override.model } : {}),
  };
}

/**
 * A run an automation started gives a new chat that names a model, but no
 * thinking level, the level its native send took (CAN-4551): the
 * Orchestrator's own level, else the target surface's default for that
 * model's provider. Otherwise the new chat takes the provider's generic one.
 */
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
  const thinkingLevel =
    target.kind === 'bot'
      ? (preferences.appAdvisorThinkingLevel ??
        preferences.defaultChatModelByProvider?.[providerType]?.thinkingLevel)
      : (target.workspaceType === 'cowork'
          ? preferences.defaultChatModelByProvider
          : preferences.defaultWorktreeModelByProvider)?.[providerType]
          ?.thinkingLevel;
  return thinkingLevel === undefined
    ? settings
    : { ...settings, thinkingEffort: thinkingLevel };
}

/**
 * A run an automation started opens an Orchestrator chat with the
 * Orchestrator's default plugins under any it chooses, as its native send did
 * (CAN-4551); a chosen selection otherwise replaces the defaults.
 */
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
  // The Orchestrator's defaults for the default Bot, a custom Bot's own.
  const defaults = await readBotTurnPluginSelections(
    botIdOf(target.id),
    await readPreferencesFile(),
  );
  return defaults && hasAnySelections(defaults) ? defaults : undefined;
}

/** A new chat's named model, validated, with the provider it runs on. */
interface NewChatModel {
  model?: string;
  providerType?: AgentProviderType;
  executionHarness?: ModelHarness;
}

/**
 * The new chat's model: a known model with an available provider. An Agent
 * that inherits the default model is pinned to the destination's default to
 * find that provider, as the native send pins it (CAN-5479).
 */
async function resolveNewChatModel(
  settings: SendAgentMessageSettings,
  target: SendTarget,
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
    try {
      model = await pinInheritingAgentToDestination(
        known,
        target.kind === 'bot' ? target.tabsProjectId : target.id,
        unattended ? { approvalCompatibleDefault: true } : undefined,
      );
    } catch (error) {
      throw validation(messageOf(error));
    }
  }
  // A known Agent whose base model is unavailable has no provider.
  const providerType = getProviderForModel(model);
  if (providerType === undefined) {
    throw validation(`${LABEL} "model" isn't available right now`);
  }
  const executionHarness = getExecutionHarnessForModel(model);
  return {
    // Project chat creation takes the Agent itself, never a route, and pins
    // it to the project's default itself; an Orchestrator chat takes it as
    // pinned here.
    model: target.kind === 'bot' ? model : known,
    providerType,
    ...(executionHarness !== undefined ? { executionHarness } : {}),
  };
}

/**
 * The runtime the destination's default model gives a new chat that names no
 * model: the Orchestrator's default, else the surface's lane default. Only a
 * send that needs it resolves it; lane resolution can be slow. `undefined`
 * when no default is dispatchable.
 */
async function resolveDefaultRuntime(
  target: SendTarget,
  unattended: boolean,
): Promise<NewChatModel | undefined> {
  const [{ readPreferencesFile }, lanes] = await Promise.all([
    import('../lib/preferences-store'),
    import('../lib/default-model-lane-resolver'),
  ]);
  const preferences = await readPreferencesFile();
  const scope =
    target.kind === 'project' && target.workspaceType === 'cowork'
      ? 'chat'
      : 'worktree';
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
            { workspaceId: target.id },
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

/**
 * The interface mode a new chat starts in. A run an automation started keeps
 * it only for a Claude chat, as the native send did, in the form a Claude chat
 * persists; others refuse it for a model that isn't Claude.
 */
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

/** A new chat's seed; the orchestration applies the agent-originated and bot seed rules. */
async function resolveNewChat(
  settings: SendAgentMessageSettings,
  named: NewChatModel,
  /** The default model's runtime, when the send resolved it. */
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
    // Any seed setting forces a new chat; without one an empty chat is reused.
    ...(Object.keys(seed).length > 0 ? { newChatSeed: seed } : {}),
    ...(selections ? { selections } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

/**
 * The package for the chat a send step in an automation's run creates,
 * resolved again for each send so no package path is kept: a converted
 * capability package install's (CAN-5479), else the part of the run's own
 * package bound to the step, as a shared workflow's packaged skills and
 * plugins are. A package that isn't intact fails the step, as it failed the
 * native prompt.
 */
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

/**
 * A run an automation started sends as the automation's own chat actions did
 * (CAN-4551): the `automation_info` banner, the automation usage source, the
 * run's owner, a scheduled run's chat staying behind the current tab, the
 * writes a converted chat automation allowed on shared connections (CAN-6252)
 * and, for a converted install, its package.
 */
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
  // CAN-8019: the same conditions hand the step's turn the trusted
  // republish context.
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

/**
 * In a run an automation started, its gate command's output goes into the
 * text's gate tokens, as the native chat actions do (CAN-4551). The text and
 * references map together, so a token inside a reference is left alone and
 * every reference moves with the text. The output is inserted as written,
 * never evaluated. Without a recorded output the tokens stay.
 */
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

/**
 * `attachment_paths`, each an existing file inside the target task's
 * attachments folder by realpath: no `..`, no symlink out, never the folder
 * itself. The paths are sent as written, so attachment prompt contexts still
 * name them. Messages never echo a path.
 */
async function containAttachmentPaths(
  target: SendTarget,
  paths: readonly string[],
): Promise<string[]> {
  // No files to contain: a task need not have an attachments folder yet.
  if (paths.length === 0) return [];
  // The folder chat delivery reads: the Orchestrator's and Cowork's managed
  // folders, else the worktree's.
  const { resolveAgentAttachmentsDir } =
    await import('../lib/agent-attachments');
  const folder = resolveAgentAttachmentsDir(
    target.tabsProjectId,
    target.taskId,
  );
  // A custom Bot's folder sits in its own home (CAN-7410): its entry guard
  // runs first.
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

function hasPluginReference(inputs: ResolvedSendAgentMessageInputs): boolean {
  return (
    inputs.textReferences?.some((reference) => reference.kind === 'plugin') ??
    false
  );
}

/** The text with its references bound against the runtime the turn runs on. */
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
    // A plugin reference binds to the provider and harness, as the native
    // send binds it (CAN-5479).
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
    // Its messages can carry reference paths; log the type only.
    logMainProcessWarn(`[pipeline-host] ${LABEL} references unresolved`, {
      errorType: errorType(error),
    });
    throw validation(
      `${LABEL} "text_references" names a file or plugin that isn't available`,
    );
  }
}

/**
 * The new chat's seed settings a native grant covers (CAN-5479): only when
 * the step asks for exactly the grant's authority, which the generated step
 * does, and brings no plugin through its references. Anything else is left
 * to D11.
 */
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
        // A project chat's model isn't D11 authority.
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

/** Settings, references and plugin authorization; no effects. */
async function resolveSend(
  inputs: ResolvedSendAgentMessageInputs,
  caller: PipelineHostActionCaller,
  target: SendTarget,
  agentOriginated: boolean,
  grant: PipelineNativeGrant | undefined,
  /** A resumed attempt whose message may already be in (past `creating`). */
  resuming = false,
): Promise<ResolvedSend> {
  const { settings } = inputs;
  // D11: the orchestration's `changesAuthority` is the backstop, and also
  // catches plugins that `text_references` bring.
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
  // Legacy file references name absolute paths no step contains; an agent's
  // run binds files through `text_references`, which stay in the workspace.
  if (agentOriginated && inputs.fileReferences !== undefined) {
    throw new PipelineHostRefusal(
      'authorization_conflict',
      AGENT_FILE_REFERENCES_MESSAGE,
    );
  }
  const attachmentPaths =
    inputs.attachmentPaths !== undefined
      ? await containAttachmentPaths(target, inputs.attachmentPaths)
      : inputs.attachments;
  // Default-Bot prompts resolve against the Orchestrator workspace, as
  // automations do; a custom Bot's against the task it sends to.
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
  // What the run's accounts are checked against (CAN-6233): an existing
  // chat's turn runs on its own selections (or the override) and the project
  // defaults it inherits, even when the step names no plugins.
  let accountSelections: () => Promise<ChatTabPluginSelections | undefined>;
  if (target.chatId !== undefined) {
    const existing = await resolveExistingChatOverride(
      target,
      target.chatId,
      settings,
      automation,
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
    );
    const chatId = target.chatId;
    const chatSelections =
      resolvedSettings.selections ?? existing.tab.pluginSelections;
    accountSelections = async (): Promise<
      ChatTabPluginSelections | undefined
    > => {
      const { resolveBackgroundChatPluginSelections } =
        await import('../plugins/global-plugin-overlay');
      // Only an automation's run reads it, and loads none of the accounts
      // an "All projects" fill put in the project (CAN-10104).
      return resolveBackgroundChatPluginSelections(chatSelections, {
        projectId: target.tabsProjectId,
        worktreeId: target.taskId,
        chatId,
        accountResolution: 'unattended',
      });
    };
  } else {
    const named = await resolveNewChatModel(settings, target, automation);
    // With no model, the default model decides what a plugin reference binds
    // to and, in a run an automation started, whether a Claude interface mode
    // and Ultra fast apply (CAN-5479).
    const defaults =
      named.providerType === undefined &&
      (hasPluginReference(inputs) ||
        (automation &&
          (settings.interfaceMode !== undefined ||
            settings.speed === 'ultrafast')))
        ? await resolveDefaultRuntime(target, automation)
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
    // A new project chat also inherits the project's defaults, as the
    // native prompt's check merges them.
    const newChatSelections = resolvedSettings.selections;
    const projectId = target.kind === 'project' ? target.id : undefined;
    accountSelections = async (): Promise<
      ChatTabPluginSelections | undefined
    > => {
      if (projectId === undefined) return newChatSelections;
      const [
        { readAutomationProjectDefaults },
        { mergePluginSelections },
        { withoutAccountsPickedOver },
      ] = await Promise.all([
        import('../plugins/global-plugin-overlay'),
        import('../lib/plugin-selection-utils'),
        import('@canopy/desktop-shared/lib/effective-plugin-selections'),
      ]);
      // As the new chat's session inherits them (CAN-10104); a layer that
      // can't be read gives the session none either.
      const inherited = await readAutomationProjectDefaults(projectId).catch(
        () => undefined,
      );
      // The chat's own account pick stands in for the project's other
      // account of that connector, as its session layers them.
      return newChatSelections
        ? mergePluginSelections(
            withoutAccountsPickedOver(inherited, newChatSelections),
            newChatSelections,
          )
        : inherited;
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
  // A run an automation started sends as the accounts its automation names,
  // or as a connector's only account; anything else stops the step before
  // anything is sent, as the automation's own send does (CAN-6233).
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
        // The chat's session layers (the person's global defaults
        // included), as the dispatched turn loads them.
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
    // A run a person started keeps the attended rule, but an account the
    // step names ("Send as") that is gone or not connected stops it rather
    // than leaving the connector out of the turn (CAN-7186). A resumed
    // attempt replays its journaled IDs instead: its message may already
    // be accepted, so it is never reported as unsent.
    const { assertWorkflowStepAccountsReady } =
      await import('../automations/automation-account-preflight');
    try {
      await assertWorkflowStepAccountsReady(settings.pluginSelections);
    } catch (error) {
      throw new PipelineHostRefusal('target_not_ready', messageOf(error));
    }
  }

  // Resolved file references win over legacy ones, as in the native send.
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

/** The accepted send: what both the outputs and the record are built from. */
interface Acceptance {
  chatId: string;
  chatCreated: boolean;
  input: AcceptedInput;
}

/** The receipt names the planned target, or the step fails loudly. */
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

/** The operation's accepted result, held while its `done` write lands. */
interface Settled {
  result?: PipelineHostActionResult;
  /** The queued send while its steer is in flight (decision E). */
  queued?: {
    outputs: Record<string, string>;
    chatSend: PipelineChatSendRecord;
  };
}

/** Records the terminal result; a failed write is logged and changes nothing. */
async function finalize(
  artifactsDir: string,
  record: SendJournalRecord,
  settled: Settled,
  result: PipelineHostActionResult,
): Promise<PipelineHostActionResult> {
  // A malformed record is never journaled; the executor refuses it as well.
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

/** The chat the journal names, for a result that never reached acceptance. */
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

/**
 * CAN-9022: the automation's tab for this attempt. A resumed attempt keeps
 * the journaled choice: a create replays its fixed tab ID, a reuse sends to
 * the same chat. A new attempt reuses the automation's open tab or opens one.
 */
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

/**
 * CAN-10645: a routine defaulted into a Bot's Primary keeps its plugins and
 * accounts for its turn, but not the new chat's model, thinking, speed, modes
 * or interface: an automation's model change resets the chat's session, and
 * the Primary keeps its own runtime and modes.
 */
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
      // UUIDs: OpenCode needs them.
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
  | { kind: 'refused'; result: PipelineHostActionResult; transient: boolean };

/** Refusals that can clear by themselves: not journaled, so a resume sends again. */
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
  };
}

const OUT_OF_CREDITS_MESSAGE =
  "Couldn't send this message because it ran out of credits.";

/**
 * Creates the chat with its first message, or sends to the given chat. A
 * send its billing preflight refused because AI Credits ran out is a
 * `no_credits` refusal, with the wallet the preflight read, so the run's
 * schedule waits for credits (CAN-5727).
 */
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
  // The preflight's own record, under the ID this step chose: the layers
  // between (a chat command dispatch, a new chat's first message) turn the
  // typed error into a plain refusal.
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
          // The orchestration awaits this before it sends the message, so a
          // replay always finds the chat it chose. A failed write stops the send
          // rather than open a window for a second message.
          onChatResolved: async ({ chatId, created }) => {
            record.ids.tabId = chatId;
            if (created) delete record.ids.reusedTab;
            else record.ids.reusedTab = true;
            record.chatId = chatId;
            record.chatCreated = created;
            record.phase = 'sending';
            await writeSendJournal(artifactsDir, record);
            // CAN-9022: the automation's tab from now on, before the message
            // is sent, so a failed send never leaves a second tab next run.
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
            // A pipeline's message waits for a code task's setup.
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

/** A steer's result; a transient refusal isn't journaled (see `TRANSIENT_REFUSALS`). */
interface SteerOutcome {
  result: PipelineHostActionResult;
  transient?: boolean;
}

/** Steers a queued message into the running turn; the state table's steer rows. */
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
    // The replay redoes the send and the steer with the same IDs either way.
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
    // D7: the message stays queued; that is not a failure.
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
    // Decision C: the turn may have taken the row between the send and the
    // steer, and its transcript write may still be landing.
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
  // The message was accepted before the steer failed: keep it on the result
  // so a delivered message is never hidden (decision E).
  const { outputs, chatSend } = sendOutcome(
    target,
    record,
    acceptance,
    'queued',
  );
  if (steer.error.code === 'not_found') {
    // The chat exists; the queued row is gone and the turn didn't take it.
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

async function runOperation(
  inputs: ResolvedSendAgentMessageInputs,
  caller: PipelineHostActionCaller,
  deps: SendAgentMessageHostDeps,
  signal: AbortSignal,
  controls: PipelineHostActionControls,
  fingerprint: string,
  grant: PipelineNativeGrant | undefined,
): Promise<PipelineHostActionResult> {
  const { artifactsDir } = controls;
  const trusted = pipelineTrustedCaller(caller);
  const source = senderSource(caller, trusted);
  const target = await resolveSendTarget(inputs, caller, deps, source);

  const read = await readSendJournal(artifactsDir, caller.idempotencyKey);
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
      // A journaled failure is not retried under the same key.
      if (read.record.result) return read.record.result;
      throw new PipelineHostRefusal(
        'target_not_ready',
        CHAT_UNREADABLE_MESSAGE,
      );
    }
  }
  if (target.primaryTab) settlePrimaryTab(target, read);
  // CAN-10645: a resumed attempt sends to the chat its first attempt chose,
  // even after the Bot's Primary moved, so it never sends a second copy.
  if (
    target.primary &&
    read.kind === 'present' &&
    read.record.chatId !== undefined
  ) {
    target.chatId = read.record.chatId;
    target.baseOutputs = { ...target.baseOutputs, chat_id: read.record.chatId };
  }
  // A resumed attempt keeps its IDs, so every dispatch below replays.
  const record =
    read.kind === 'present'
      ? read.record
      : newRecord(caller, fingerprint, target);

  const resolved = await resolveSend(
    withGateOutput(
      target.primary?.defaulted ? withPrimaryTurnSettings(inputs) : inputs,
      caller,
    ),
    caller,
    target,
    trusted.agentOrigin !== undefined,
    grant,
    // From `sending` on, the message may already be in: replay recovers it
    // by its journaled IDs. Before that nothing was sent, so it is checked.
    // Accepted trade-off (CAN-7186): an attempt that stopped after writing
    // `sending` but before acceptance resumes unchecked, since neither the
    // transcript (a queued message isn't in it) nor the chat port can prove
    // the message was never accepted, and a refusal then could hide one that
    // was.
    read.kind === 'present' && read.record.phase !== 'creating',
  );

  const settled: Settled = {};
  controls.registerTimeoutFinalizer(async () => {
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
    return failure(
      target,
      'target_not_ready',
      TIMED_OUT_MESSAGE,
      recordedChatOutputs(record),
    );
  });

  if (read.kind === 'absent') {
    // The last signal check, against the caller that started the operation;
    // a caller that joins it shares that outcome. Once the IDs are on disk,
    // dispatch may start and the operation runs to completion whatever its
    // callers do.
    signal.throwIfAborted();
    await writeSendJournal(artifactsDir, record);
  }

  const sent = await dispatchSend(
    target,
    record,
    resolved,
    source,
    deps,
    artifactsDir,
    caller,
  );
  if (sent.kind === 'refused') {
    // A chat the creation made before its message was refused is reported.
    const result: PipelineHostActionResult = {
      ...sent.result,
      outputs: { ...sent.result.outputs, ...recordedChatOutputs(record) },
    };
    // Nothing was sent; the journal keeps its IDs, so a resume replays them.
    if (sent.transient) return result;
    return finalize(artifactsDir, record, settled, result);
  }
  const { acceptance } = sent;
  const { input } = acceptance;
  // A chat that went idle before the send started the turn: no steer needed.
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
  // The steer can outlast the deadline; the message is already queued.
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
    // An unexpected steer error still reports the queued message (decision
    // E). The journal stays `steering`, so a resume steers again.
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
  // A transient refusal leaves the journal `steering`: a resume steers again.
  if (steered.transient) return steered.result;
  return finalize(artifactsDir, record, settled, steered.result);
}

interface LiveOperation {
  fingerprint: string;
  result: Promise<PipelineHostActionResult>;
  /** The operation's timeout finalizer once registered; joiners share it. */
  shared: {
    finalizer?: () => Promise<PipelineHostActionResult | undefined>;
  };
}

/** One live operation per idempotency key: concurrent callers share it. */
const liveOperations = new Map<string, LiveOperation>();

export async function runSendAgentMessageHostAction(
  inputs: ResolvedSendAgentMessageInputs,
  caller: PipelineHostActionCaller,
  deps: SendAgentMessageHostDeps,
  signal: AbortSignal,
  controls: PipelineHostActionControls | undefined,
): Promise<PipelineHostActionResult> {
  // Internal contract errors: no effects, not typed refusals.
  if (!controls) throw new Error(`${LABEL} needs host controls`);
  if (!caller.idempotencyKey) {
    throw new Error(`${LABEL} needs an idempotency key`);
  }
  if (signal.aborted) throw abortError();
  const key = caller.idempotencyKey;
  // CAN-5479: what a converted agent automation's native action set, when
  // it holds for this very run. Only an agent's automation has one to read.
  const grant =
    caller.agentOrigin !== undefined && caller.initiator?.kind === 'automation'
      ? await (deps.resolveNativeGrant ?? resolvePipelineNativeGrant)(caller)
      : undefined;
  if (signal.aborted) throw abortError();
  // The raised request (`text_file` already read), the run's owner and
  // agent origin, and its grant, before any main-side resolution: a replay
  // after the grant stopped holding is a different request.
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
    // A joiner's own deadline reports what the operation would. Before the
    // operation registers its finalizer, the runner's generic timeout stands.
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
