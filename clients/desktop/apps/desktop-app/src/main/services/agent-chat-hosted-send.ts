import { isDeepStrictEqual } from 'node:util';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { AgentSenderContextError } from '@canopy/core-runtime/node/chat/host/messaging/agent-sender-context-error';
import type { AgentSendAcceptanceFacts } from '@canopy/desktop-shared/lib/chat-send-actions';
import {
  FAIL_CLOSED_APPROVAL_MODE,
  getExecutionHarnessForModel,
  isTerminalBackedInterfaceMode,
  type ChatCommand,
  type ChatCommandExecutionOptions,
  type ChatCommandRequest,
  type ChatCommandResult,
  type ChatSendAdmittedApproval,
  type ChatSendMessageRequest,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { classifyChatScopeProject } from '@canopy/protocol/chat-targets';
import { automationDispatchRequestFields } from '../agent-messaging/automation-dispatch';
import { MessageSavedWithoutTurnError } from '../agent-messaging/message-saved-error';
import {
  isChatLimitRefusal,
  refusesApprovalMode,
} from '../agent-messaging/passing-refusals';
import {
  agentSendTargetReadiness,
  changesAuthority,
} from '../agent-messaging/sender-context';
import {
  billedProviderFor,
  effectiveTabAiCreditsRouting,
} from '../agents/effective-ai-credits-routing';
import { resolvePersistedApprovalMode } from '../approvals/approval-rule-sources';
import { getApprovalSettingsRevision } from '../approvals/rule-revisions';
import {
  AGENT_START_BUSY_MESSAGE,
  AgentChatSendAttempt,
  AgentSendWithdrawnError,
  AgentTurnNotStartedError,
  AgentTurnUnconfirmedError,
  isAutomationSend,
  registerPendingAgentSend,
  runAgentChatSendAttempt,
} from '../canopy-runtime/agent-chat-send-attempt';
import { isChatTabFieldRead } from '../canopy-runtime/daemon-chat-tab-fields';
import { desktopChatReader } from '../canopy-runtime/desktop-runtime-identity';
import {
  asOneSend,
  isStartBusy,
  mayBeSavedBefore,
  readRepeatingWhileBusy,
  SERVICE_BUSY_SEND_MESSAGE,
  serviceBusySend,
  withOwnRepeats,
} from '../canopy-runtime/service-overload-repeat';
import {
  chatUnreadWhileBusy,
  saysServiceBusy,
} from '../lib/chat-send-refusals';
import {
  readChatTabsFile,
  withMainHostedChatReads,
} from '../lib/chat-tabs-reader';
import {
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import {
  leftClaudeTerminalOpen,
  mayBeInClaudeTerminal,
} from '../lib/terminal-driven-chat';
import {
  claimWorktreeGitSetup,
  waitForWorktreeGitSetup,
} from '../lib/worktree-git-setup';
import {
  agentSendForDaemon,
  agentSendLink,
  createAgentDaemonSend,
  runsAppBackgroundWork,
  unconfirmedSend,
} from './agent-chat-daemon-send';
import {
  forgetAgentSend,
  leaveAgentSendForLater,
  noteAgentSend,
} from './unconfirmed-agent-sends';
import {
  automationRunEnded,
  runsAnotherTurn,
  chatFreeWait,
} from './automation-chat-turns';
import { assertAutomationPaid } from './automation-send-payer';
import { ChatSendCommitRefusedError } from './chat-dispatch-authorization';
import {
  chatSendAdmissionCheck,
  type ChatSendAdmissionCheck,
} from './chat-send-admission';
import type { ChatServiceOptions } from './chat-service';
import {
  chatHoldsMessage,
  scheduleMessageOf,
  sendScheduleMessageInCoreDaemon,
  settleHeldMessage,
} from './schedule-message-daemon-send';
import {
  isMessageLimitedToAsk,
  limitedToAsk,
} from '../automations/bot-schedule-access';
import { withoutUnseenStartClaim } from '../automations/schedule-maker';

type SendCommand = Extract<ChatCommand, { type: 'chat.send_message' }>;
type SenderFacts = Pick<
  ChatSendMessageRequest,
  'agentSent' | 'agentSenderProvenance' | 'hiddenContext'
>;

const CARRIED_FIELDS: ReadonlySet<string> = new Set([
  'type',
  'chatId',
  'userMessageId',
  'text',
  'agentSent',
  'agentSenderProvenance',
  'hiddenContext',
  'agentSendSetup',
  'inputMode',
  'turnOverride',
  'automationDispatch',
]);

const FILE_FIELDS = [
  'fileReferences',
  'attachmentPaths',
  'attachmentPromptContexts',
] as const satisfies readonly (keyof SendCommand)[];

class AgentSendRefusal extends Error {
  constructor(
    message: string,
    readonly outcome: 'rejected' | 'not_found' = 'rejected',
  ) {
    super(message);
    this.name = 'AgentSendRefusal';
  }
}

export class AgentSendKeptInAppError extends Error {
  constructor(readonly reason: string) {
    super(`Nothing was sent to the background service: ${reason}`);
    this.name = 'AgentSendKeptInAppError';
  }
}

const CHAT_BUSY =
  'This chat is busy with another turn. Send the message again when its turn ends.';
const BACKGROUND_WORK =
  'Sending this message would stop background work that is still running in the chat. Send it again when that work ends.';
const UNCONFIRMED =
  'Whether this message was sent could not be confirmed. Do not send it again before checking the chat.';
const WITHDRAWN = 'Message withdrawn.';
const SETTINGS_CHANGED =
  'This chat’s settings were changed just now. Nothing was sent. Send the message again.';
const PLUGINS_UNREAD =
  'This chat’s plugins couldn’t be read, so nothing was sent. Try again.';
const TERMINAL_CHAT =
  'Claude Code terminal chats cannot take an agent’s message on the background service yet.';
const RUN_ENDED = 'This automation’s run ended first. Nothing was sent.';
const PASSES_WITH_TIME: ReadonlySet<string> = new Set([
  CHAT_BUSY,
  BACKGROUND_WORK,
]);

function assertCarried(command: SendCommand): void {
  const uncarried = Object.entries(command).some(
    ([field, value]) =>
      value !== undefined &&
      !(Array.isArray(value) && value.length === 0) &&
      !CARRIED_FIELDS.has(field),
  );
  if (
    command.automationDispatch &&
    FILE_FIELDS.some((field) => command[field]?.length)
  )
    throw new AgentSendRefusal(
      'An automation can’t send files to this chat on the background service yet. Nothing was sent. Send the message yourself to include them.',
    );
  if (command.inputMode === 'voice' && !command.automationDispatch)
    throw new AgentSendRefusal(
      'This chat can’t send dictated messages yet. Type the message and try again.',
    );
  if (uncarried)
    throw new AgentSendRefusal(
      'This message carries attachments or settings that chats on the background service cannot take yet.',
    );
}

function setupRefusal(outcome: 'failed' | 'cancelled'): string {
  return outcome === 'cancelled'
    ? "Couldn't send the message because Git setup was cancelled."
    : "Couldn't send the message because Git setup failed.";
}

async function awaitSetup(
  { projectId, worktreeId }: ChatCommandRequest,
  command: SendCommand,
): Promise<void> {
  if (!command.agentSendSetup) return;
  const outcome = await waitForWorktreeGitSetup(projectId, worktreeId);
  if (outcome === undefined || outcome === 'ready') return;
  void claimWorktreeGitSetup(projectId, worktreeId);
  throw new AgentSendRefusal(setupRefusal(outcome));
}

async function readTab(
  target: { projectId: string; worktreeId: string },
  chatId: string,
): Promise<PersistedChatTab> {
  const { tabs } = await readChatTabsFile(target.projectId, target.worktreeId);
  const tab = tabs.find((candidate) => candidate.id === chatId);
  if (!tab || (tab.kind ?? 'chat') !== 'chat')
    throw new AgentSendRefusal(
      'The target chat is not available.',
      'not_found',
    );
  if (tab.readOnly) throw new AgentSendRefusal('Target chat is readonly');
  return tab;
}

function chatSettings(tab: PersistedChatTab): Partial<ChatSendMessageRequest> {
  if (mayBeInClaudeTerminal(tab)) throw new AgentSendRefusal(TERMINAL_CHAT);
  const { providerType, model, executionHarness } = tab;
  const harness =
    executionHarness ??
    (model ? getExecutionHarnessForModel(model) : undefined) ??
    providerType;
  const codex = harness === undefined || harness === 'codex';
  const modelConfig =
    codex || isChatTabFieldRead(tab, 'modelConfig')
      ? tab.modelConfig
      : undefined;
  const fastMode =
    codex &&
    modelConfig?.speed === undefined &&
    modelConfig?.fastMode === undefined
      ? tab.codexFastModeEnabled
      : undefined;
  const thinkingLevel = modelConfig?.thinkingLevel ?? tab.thinkingLevel;
  if (thinkingLevel === 'persistent')
    throw new AgentSendRefusal(
      'Persistent effort cannot be confirmed on the background service yet.',
    );
  const { pluginSelections, selectedRepoId, proposalMode, planMode } = tab;
  const aiCreditsRouting = effectiveTabAiCreditsRouting(
    tab.aiCreditsRouting,
    billedProviderFor(providerType, executionHarness),
  );
  const sdkSessionId = isChatTabFieldRead(tab, 'sdkSessionId')
    ? tab.sdkSessionId
    : undefined;
  return {
    ...(providerType && { providerType }),
    ...(model && { model }),
    ...(executionHarness && { executionHarness }),
    ...(modelConfig && { modelConfig }),
    ...(thinkingLevel && { thinkingLevel }),
    ...(typeof fastMode === 'boolean' && { codexFastModeEnabled: fastMode }),
    ...(planMode && { planMode: true }),
    ...(tab.interfaceMode &&
      !isTerminalBackedInterfaceMode(tab.interfaceMode) && {
        interfaceMode: tab.interfaceMode,
      }),
    ...(pluginSelections && { pluginSelections }),
    ...(selectedRepoId && { selectedRepoId }),
    ...(proposalMode && { codexProposalMode: proposalMode }),
    ...(aiCreditsRouting && { aiCreditsRouting }),
    ...(tab.subscriptionBillingOverride && {
      subscriptionBillingOverride: true,
    }),
    ...(sdkSessionId && { sdkSessionId }),
    deferredToolsAllowed: tab.deferredToolsAllowed ?? true,
  };
}

function assertSettingsHold(
  prepared: ChatSendMessageRequest,
  before: Partial<ChatSendMessageRequest>,
  now: Partial<ChatSendMessageRequest>,
): void {
  const same = (one: unknown, other: unknown): boolean =>
    isDeepStrictEqual(structuredClone(one), structuredClone(other));
  const fields = new Set([...Object.keys(before), ...Object.keys(now)]);
  fields.delete('sdkSessionId');
  for (const field of fields) {
    const value: unknown = Reflect.get(now, field);
    if (
      !same(value, Reflect.get(before, field)) &&
      !same(value, Reflect.get(prepared, field))
    )
      throw new AgentSendRefusal(SETTINGS_CHANGED);
  }
}

function capsApproval({
  agentSenderProvenance: provenance,
}: SendCommand): boolean {
  return (
    provenance?.sender.kind === 'project' ||
    (provenance !== undefined &&
      'agentOrigin' in provenance &&
      provenance.agentOrigin !== undefined)
  );
}

function overrideFields(
  { turnOverride, agentSenderProvenance: provenance }: SendCommand,
  tab: PersistedChatTab,
  settings: Partial<ChatSendMessageRequest>,
): Partial<ChatSendMessageRequest> {
  if (!turnOverride) return {};
  if (provenance?.sender.kind !== 'pipeline')
    throw new AgentSenderContextError(
      'validation_failed',
      'Only a pipeline send carries per-turn settings.',
    );
  if (
    'agentOrigin' in provenance &&
    provenance.agentOrigin &&
    changesAuthority(turnOverride)
  )
    throw new AgentSenderContextError(
      'authorization_conflict',
      'An agent-originated run cannot change the target chat’s model, plan mode, plugins or approvals.',
    );
  const { model, providerType, executionHarness, modelConfig, planMode } =
    turnOverride;
  const harness =
    settings.executionHarness ??
    (settings.model ? getExecutionHarnessForModel(settings.model) : undefined);
  if (
    turnOverride.resetRuntime ||
    (model !== undefined && model !== settings.model) ||
    (providerType !== undefined && providerType !== settings.providerType) ||
    (executionHarness !== undefined && executionHarness !== harness) ||
    (modelConfig !== undefined &&
      !isDeepStrictEqual(modelConfig, settings.modelConfig)) ||
    (planMode !== undefined && planMode !== (settings.planMode ?? false))
  )
    throw new AgentSendRefusal(
      'This message changes the chat’s model, effort or plan mode, which chats on the background service cannot save with a message yet.',
    );
  const { approvalMode, pluginSelections } = turnOverride;
  return {
    turnOverride,
    ...(pluginSelections && { pluginSelections }),
    ...(approvalMode && {
      approvalMode,
      admittedApproval: {
        approvalMode,
        sessionApprovalRules: tab.sessionApprovalRules ?? [],
      },
    }),
  };
}

function automationOf(command: SendCommand): SendCommand['automationDispatch'] {
  const { automationDispatch } = command;
  if (automationDispatch && !isAutomationSend(command))
    throw new AgentSenderContextError(
      'validation_failed',
      'Only an automation’s own send carries automation dispatch facts.',
    );
  const sender = command.agentSenderProvenance?.sender;
  if (
    !automationDispatch &&
    sender?.kind === 'pipeline' &&
    sender.automationId !== undefined
  )
    throw new AgentSendRefusal(
      'This automation’s message came without its automation’s name and owner. Nothing was sent.',
    );
  return automationDispatch;
}

async function readDefaultMode(target: {
  projectId: string;
  worktreeId: string;
}): Promise<() => ChatSendAdmittedApproval['approvalMode']> {
  const revision = getApprovalSettingsRevision();
  const mode = await resolvePersistedApprovalMode(
    target.projectId,
    target.worktreeId,
  );
  return () =>
    revision === getApprovalSettingsRevision()
      ? mode
      : FAIL_CLOSED_APPROVAL_MODE;
}

const firstFacts = new Map<string, { messageId: string; facts: SenderFacts }>();
const MAX_FIRST_FACTS = 256;

function senderIdentity({
  agentSent,
  agentSenderProvenance,
  hiddenContext,
}: SenderFacts): unknown {
  return {
    sender: agentSent && 'sender' in agentSent ? agentSent.sender : agentSent,
    provenance: { ...agentSenderProvenance, capturedAt: undefined },
    hiddenContext,
  };
}

function factsOf(key: string, command: SendCommand): SenderFacts {
  const facts: SenderFacts = {
    agentSent: command.agentSent,
    agentSenderProvenance: command.agentSenderProvenance,
    hiddenContext: command.hiddenContext,
  };
  const first = firstFacts.get(key);
  if (
    first?.messageId === command.userMessageId &&
    isDeepStrictEqual(senderIdentity(first.facts), senderIdentity(facts))
  )
    return first.facts;
  if (!first) firstFacts.set(key, { messageId: command.userMessageId, facts });
  for (const oldest of firstFacts.keys()) {
    if (firstFacts.size <= MAX_FIRST_FACTS) break;
    firstFacts.delete(oldest);
  }
  return facts;
}

type EarlierSend =
  | { readonly kind: 'other' }
  | { readonly kind: 'queued'; readonly queuedMessageId: string }
  | { readonly kind: 'saved' };

interface EarlierSendReadOptions {
  readonly askOnce?: boolean;
}

async function readEarlierSend(
  request: ChatCommandRequest,
  command: SendCommand,
  { askOnce = false }: EarlierSendReadOptions = {},
): Promise<EarlierSend> {
  const ask = <T>(query: () => Promise<T>): Promise<T> =>
    askOnce ? query() : readRepeatingWhileBusy(query);
  const { getActiveDesktopRuntimeIfAccepting } =
    await import('../canopy-runtime/desktop-runtime');
  const runtime = getActiveDesktopRuntimeIfAccepting();
  if (!runtime) throw new Error('The background service cannot be read now.');
  const { chatId, userMessageId } = command;
  const scope = {
    workspaceId: request.projectId,
    worktreeId: request.worktreeId,
  };
  const caller = desktopChatReader('agent-chat-send');
  return withOwnRepeats(async (): Promise<EarlierSend> => {
    const found = await ask(() =>
      runtime.query(
        'core.chat.send.receipt',
        {
          scope: { ...scope, chatId },
          commandId: request.commandId,
        },
        { caller },
      ),
    );
    if (
      found.outcome !== 'matched' ||
      found.receipt.outcome !== 'applied' ||
      found.receipt.messageId !== userMessageId
    )
      return { kind: 'other' };
    const snapshot = await ask(() =>
      runtime.query('core.chat.snapshot.get', { scope, chatId }, { caller }),
    );
    const state = snapshot.runtimeByChatId[chatId];
    const row = state?.queuedInputs?.find(
      ({ inputId }) => inputId === userMessageId,
    );
    if (row) return { kind: 'queued', queuedMessageId: row.queueId };
    return { kind: 'saved' };
  });
}

async function assertKeepsBackgroundWork(
  request: ChatSendMessageRequest,
): Promise<void> {
  const { sendStopsBackgroundWork } = await import('../lib/turn-session-reuse');
  if (await sendStopsBackgroundWork(request))
    throw new AgentSendRefusal(BACKGROUND_WORK);
}

function ownRefusal(error: unknown): unknown {
  const cause =
    error instanceof CanopyOperationError ? error.runtimeCause : undefined;
  return cause instanceof AgentSendRefusal || isTypedRefusal(cause)
    ? cause
    : error;
}

function isTypedRefusal(
  error: unknown,
): error is ChatSendCommitRefusedError | AgentSenderContextError {
  return (
    error instanceof ChatSendCommitRefusedError ||
    error instanceof AgentSenderContextError
  );
}

async function noted(
  message: ChatSendMessageRequest,
  commandId: string,
): Promise<boolean> {
  try {
    await noteAgentSend(unconfirmedSend(message, commandId));
    return true;
  } catch (error) {
    logMainProcessWarn(
      `[agent-send] Message ${message.userMessageId} to chat ${message.chatId} stays in the app, because it could not be noted for a restart`,
      error,
    );
    return false;
  }
}

export function sendAgentChatOnDaemonRows(
  ...send: Parameters<typeof sendOnDaemonRows>
): Promise<ChatCommandResult> {
  return asOneSend(() => sendOnDaemonRows(...send));
}

async function sendOnDaemonRows(
  request: ChatCommandRequest,
  executionOptions: ChatCommandExecutionOptions = {},
  {
    onlyInCoreDaemon = false,
    limited = false,
  }: { readonly onlyInCoreDaemon?: boolean; readonly limited?: boolean } = {},
): Promise<ChatCommandResult> {
  const { command, commandId, projectId, worktreeId } = request;
  if (command.type !== 'chat.send_message')
    throw new Error('Expected a chat message.');
  const { chatId, userMessageId } = command;
  const target = { projectId, worktreeId, chatId };
  const ids = { entityId: chatId, messageId: userMessageId };
  const key = JSON.stringify([projectId, worktreeId, commandId]);
  let tab: PersistedChatTab | undefined;
  let check: ChatSendAdmissionCheck | undefined;
  let built: ChatSendMessageRequest | undefined;
  let settings: Partial<ChatSendMessageRequest> = {};
  let sendToDaemon: (() => Promise<void>) | undefined;
  const unconfirmed = (cause: unknown): Error =>
    sendToDaemon
      ? new AgentTurnUnconfirmedError(cause)
      : Object.assign(new Error(UNCONFIRMED), { cause });
  const assertCurrent = (): void => {
    executionOptions.beforeCommit?.();
    if (command.automationDispatch && automationRunEnded(command))
      throw new AgentSendRefusal(RUN_ENDED);
    const refusal = tab && check?.(tab);
    if (refusal !== undefined) throw new AgentSendRefusal(refusal);
  };
  const attempt = new AgentChatSendAttempt(userMessageId, {
    commandId,
    model: (): ChatSendMessageRequest['model'] => built?.model,
    refresh: async (prepared): Promise<void> => {
      tab = await withMainHostedChatReads(
        {
          ...target,
          onServiceBusy: () => {
            throw serviceBusySend(undefined);
          },
        },
        () => readTab(target, chatId),
      );
      assertSettingsHold(prepared, settings, chatSettings(tab));
    },
    assertCurrent,
    assertReady: async (): Promise<void> => {
      if (
        built?.agentSendSetup &&
        (await agentSendTargetReadiness(built)) === 'pending'
      )
        throw new AgentSenderContextError(
          'target_not_ready',
          'The target task is still being set up.',
        );
    },
  });
  const unasked = (): boolean =>
    attempt.reached === 'main' || attempt.reached === 'refused';
  const isBusy = (thrown: unknown): boolean => {
    if (!unasked() || attempt.cancelled) return false;
    const error = ownRefusal(thrown);
    if (
      isTypedRefusal(error) ||
      error instanceof AgentSendKeptInAppError ||
      refusesApprovalMode(error)
    )
      return false;
    const busy =
      error instanceof AgentSendRefusal
        ? PASSES_WITH_TIME.has(error.message)
        : attempt.busy ||
          (error instanceof Error && error.name === 'ChatTurnBusyError') ||
          runsAnotherTurn({ ...target, userMessageId });
    if (busy) attempt.tryAgain();
    return busy;
  };
  const refused = (
    reason: string,
    outcome: ChatCommandResult['outcome'] = 'rejected',
  ): ChatCommandResult => {
    if (unasked() && firstFacts.get(key)?.messageId === userMessageId)
      firstFacts.delete(key);
    return { commandId, revision: attempt.revision, outcome, reason, ...ids };
  };
  let reported = false;
  const accepted = (
    outcome: 'applied' | 'already_applied' = 'applied',
  ): ChatCommandResult => {
    if (!reported) {
      reported = true;
      const facts: AgentSendAcceptanceFacts = attempt.acceptance ?? {
        acceptedInputId: userMessageId,
        disposition: 'started',
        acceptedAt: new Date().toISOString(),
      };
      try {
        executionOptions.onAgentSendAccepted?.(facts);
      } catch {}
    }
    return { commandId, revision: attempt.revision, outcome, ...ids };
  };
  const acceptedInQueue = (queuedMessageId: string): ChatCommandResult => {
    attempt.acceptance = {
      acceptedInputId: userMessageId,
      disposition: 'queued',
      queuedMessageId,
      acceptedAt: new Date().toISOString(),
    };
    return accepted('already_applied');
  };
  const queuedBefore = async (
    options?: EarlierSendReadOptions,
  ): Promise<ChatCommandResult | undefined> => {
    const earlier = await readEarlierSend(request, command, options).catch(
      (cause: unknown) => {
        logMainProcessWarn(
          `[agent-send] Could not look up message ${userMessageId} to chat ${chatId}`,
          cause,
        );
        return undefined;
      },
    );
    if (earlier?.kind !== 'queued') return undefined;
    await forgetAgentSend(commandId);
    return acceptedInQueue(earlier.queuedMessageId);
  };
  const reads = {
    ...target,
    onServiceBusy: (): void => {
      if (attempt.reached === 'main') throw chatUnreadWhileBusy();
    },
  };
  const unregister = registerPendingAgentSend(target, attempt);
  try {
    if (classifyChatScopeProject(projectId) !== 'workspace')
      throw new AgentSendRefusal(
        'This chat cannot run on the background service yet.',
      );
    assertCarried(command);
    const automation = automationOf(command);
    assertCurrent();
    await awaitSetup(request, command);
    const untilFree =
      automation &&
      chatFreeWait(
        { ...target, userMessageId },
        { isBusy, assertWanted: () => attempt.assertCurrent() },
      );
    if (automation) attempt.assertCurrent();
    for (let sent = false; !sent;) {
      sendToDaemon = undefined;
      try {
        await withMainHostedChatReads(reads, async () => {
          tab = await readTab(target, chatId);
          check = chatSendAdmissionCheck({ ...target, userMessageId });
          const defaultMode =
            check || capsApproval(command)
              ? await readDefaultMode(target)
              : undefined;
          const stored = chatSettings(tab);
          if (
            await leftClaudeTerminalOpen({
              ...target,
              interfaceMode: tab.interfaceMode,
            })
          )
            throw new AgentSendRefusal(TERMINAL_CHAT);
          settings = stored;
          const override = overrideFields(command, tab, stored);
          if (
            automation &&
            override.pluginSelections === undefined &&
            !isChatTabFieldRead(tab, 'pluginSelections')
          )
            throw new AgentSendRefusal(PLUGINS_UNREAD);
          const asked: ChatSendMessageRequest = {
            ...target,
            userMessageId,
            text: command.text,
            ...stored,
            ...override,
            ...factsOf(key, command),
            ...(command.agentSendSetup && {
              agentSendSetup: command.agentSendSetup,
            }),
            ...(command.inputMode && { inputMode: command.inputMode }),
            ...(defaultMode && {
              admittedApproval: {
                approvalMode: tab.approvalMode ?? defaultMode(),
                sessionApprovalRules: tab.sessionApprovalRules ?? [],
              },
            }),
            initiationSource: 'user',
            ...automationDispatchRequestFields(automation),
          };
          built = asked;
          assertCurrent();
          const link = agentSendLink();
          const message = await withoutUnseenStartClaim(asked);
          built = message;
          assertCurrent();
          const asks = limited || (await isMessageLimitedToAsk(message));
          const own = scheduleMessageOf(message);
          if (own && runsAnotherTurn({ ...target, userMessageId }))
            throw new AgentSendRefusal(CHAT_BUSY);
          const outcome =
            own &&
            (await sendScheduleMessageInCoreDaemon(
              message,
              own,
              tab,
              attempt,
              asks,
            ));
          if (outcome === 'busy') throw new AgentSendRefusal(CHAT_BUSY);
          if (outcome === 'sent' || outcome === 'already_there') {
            attempt.handedOff = true;
            accepted(outcome === 'sent' ? 'applied' : 'already_applied');
            return;
          }
          const { getRegisteredAppAdvisorSurfaces, sendWorktreeChatMessage } =
            await import('./chat-service');
          const options: ChatServiceOptions = {
            getWindow: getRegisteredAppAdvisorSurfaces()?.getMainWindow,
            sender: automation ? 'schedule' : 'agent_message',
            preserveActiveTab: true,
            preserveTransientRetry: true,
            ...(automation?.executionContext !== undefined && {
              executionContext: automation.executionContext,
            }),
            beforeCommit: () => attempt.assertCurrent(),
            onTurnAccepted: () => {
              attempt.handedOff = true;
              accepted();
            },
          };
          const forDaemon = await agentSendForDaemon(message, tab, link);
          if (automation && typeof forDaemon !== 'string') {
            if (await settleHeldMessage(message, attempt)) {
              attempt.handedOff = true;
              accepted('already_applied');
              return;
            }
            const { modelPaidFor } =
              await import('../canopy-runtime/agent-chat-route');
            await assertAutomationPaid(
              {
                ...message,
                ...(message.model && {
                  model: await modelPaidFor(message.model, projectId),
                }),
              },
              automation.executionContext ?? tab.executionContext,
            );
          }
          sendToDaemon =
            typeof forDaemon !== 'string' && (await noted(message, commandId))
              ? createAgentDaemonSend(
                  message,
                  asks ? limitedToAsk(forDaemon) : forDaemon,
                  attempt,
                  {
                    commandId,
                    link,
                    beforeSave: () => {
                      if (runsAppBackgroundWork(message))
                        throw new AgentSendRefusal(BACKGROUND_WORK);
                    },
                  },
                )
              : undefined;
          if (!sendToDaemon) {
            const keptBy =
              typeof forDaemon === 'string' ? forDaemon : 'not_noted';
            logMainProcessInfo(
              `[agent-send] ${automation ? 'Automation' : 'Agent'} message ${userMessageId} to chat ${chatId} runs in the app: ${keptBy}`,
            );
            if (onlyInCoreDaemon) throw new AgentSendKeptInAppError(keptBy);
          }
          const sendOnce = async (again = false): Promise<void> => {
            if (
              !(again && sendToDaemon) &&
              runsAnotherTurn({ ...target, userMessageId })
            )
              throw new AgentSendRefusal(CHAT_BUSY);
            if (!sendToDaemon) {
              await assertKeepsBackgroundWork(message);
              await sendWorktreeChatMessage(
                asks ? limitedToAsk(message) : message,
                options,
              );
              return;
            }
            await sendToDaemon();
            attempt.handedOff = true;
            accepted();
          };
          await runAgentChatSendAttempt(attempt, () =>
            sendOnce().catch((thrown: unknown) => {
              const error = ownRefusal(thrown);
              if (
                attempt.reached !== 'asked' ||
                attempt.cancelled ||
                isTypedRefusal(error)
              )
                throw error;
              logMainProcessWarn(
                `[agent-send] The answer for message ${userMessageId} to chat ${chatId} was lost; asking again`,
                error,
              );
              return sendOnce(true);
            }),
          );
        });
        sent = true;
      } catch (error) {
        if (!untilFree) throw error;
        if (sendToDaemon && attempt.neverSaved)
          await forgetAgentSend(commandId);
        await untilFree(error);
      }
    }
    return accepted();
  } catch (thrown) {
    const error = ownRefusal(thrown);
    if (reported) return accepted();
    if (onlyInCoreDaemon && attempt.reached === 'main' && !attempt.cancelled) {
      firstFacts.delete(key);
      if (error instanceof AgentSendKeptInAppError) throw error;
      if (error instanceof AgentSendRefusal)
        throw new AgentSendKeptInAppError(error.message);
    }
    if (error instanceof AgentTurnNotStartedError) {
      if (command.automationDispatch)
        throw new MessageSavedWithoutTurnError(
          userMessageId,
          Reflect.get(error, 'cause'),
        );
      return refused(error.message);
    }
    if (error instanceof AgentSendWithdrawnError) return refused(WITHDRAWN);
    if (error instanceof AgentTurnUnconfirmedError) throw error;
    if (attempt.reached === 'conflict') {
      const earlier = await readEarlierSend(request, command).catch(
        (cause: unknown) => {
          throw unconfirmed(cause);
        },
      );
      if (
        earlier.kind === 'other' &&
        command.automationDispatch &&
        (await chatHoldsMessage({ ...target, userMessageId })) !== 'no'
      )
        throw new Error(UNCONFIRMED);
      if (earlier.kind === 'other')
        return refused(
          attempt.reason ?? 'This command was used for another message.',
        );
      if (earlier.kind === 'saved') throw unconfirmed(error);
      return acceptedInQueue(earlier.queuedMessageId);
    }
    if (attempt.neverSaved) {
      if (isTypedRefusal(error)) {
        const code =
          error instanceof AgentSenderContextError ? ` (${error.code})` : '';
        if (!attempt.cancelled)
          logMainProcessInfo(
            `[agent-send] Message ${userMessageId} to chat ${chatId} was refused before it was saved: ${error.message}${code}`,
          );
        throw error;
      }
      if (attempt.cancelled) return refused(WITHDRAWN);
      if (error instanceof AgentSendRefusal) {
        logMainProcessInfo(
          `[agent-send] Message ${userMessageId} to chat ${chatId} was refused before it was saved: ${error.message}`,
        );
        return refused(error.message, error.outcome);
      }
      if (error instanceof Error) {
        logMainProcessWarn(
          `[agent-send] Message ${userMessageId} to chat ${chatId} was refused before it was saved`,
          error,
        );
        if (isStartBusy(error)) return refused(SERVICE_BUSY_SEND_MESSAGE);
        if (saysServiceBusy(error)) {
          const remembered = mayBeSavedBefore({
            chatId,
            messageId: userMessageId,
          });
          const queued = await queuedBefore({ askOnce: !remembered });
          if (queued) return queued;
          if (remembered) throw unconfirmed(error);
          return refused(SERVICE_BUSY_SEND_MESSAGE);
        }
        return refused(
          !isChatLimitRefusal(error) &&
            (attempt.busy || error.name === 'ChatTurnBusyError')
            ? CHAT_BUSY
            : error.message,
        );
      }
    }
    if (sendToDaemon && attempt.reached === 'asked' && !attempt.neverSaved) {
      const queued = await queuedBefore();
      if (queued) return queued;
    }
    if (sendToDaemon && !attempt.neverSaved) throw unconfirmed(error);
    if (attempt.reached === 'saved') {
      logMainProcessWarn(
        `[agent-send] Message ${userMessageId} to chat ${chatId} is saved, but its turn did not start`,
        error,
      );
      if (command.automationDispatch)
        throw new MessageSavedWithoutTurnError(userMessageId, error);
      return isStartBusy(error)
        ? refused(AGENT_START_BUSY_MESSAGE)
        : accepted();
    }
    if (isTypedRefusal(error) || attempt.reached === 'claiming')
      throw Object.assign(new Error(UNCONFIRMED), { cause: error });
    throw error;
  } finally {
    if (sendToDaemon && attempt.neverSaved) await forgetAgentSend(commandId);
    else if (sendToDaemon) leaveAgentSendForLater(commandId);
    unregister();
  }
}

export function resetAgentChatHostedSendsForTests(): void {
  firstFacts.clear();
}
