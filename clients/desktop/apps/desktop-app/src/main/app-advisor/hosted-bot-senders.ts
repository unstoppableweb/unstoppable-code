import { isDeepStrictEqual } from 'node:util';
import {
  getExecutionHarnessForModel,
  resolveProviderModelConfig,
  type AgentProviderType,
  type ChatSendMessageRequest,
  type ChatSendMessageResult,
} from '@canopy/desktop-shared/types';
import { SLACK_AMBIENT_UNAVAILABLE_REFUSAL } from '@canopy/protocol/remote-control/channels';
import { chatHasNativeBackgroundWork } from '@canopy/core-runtime/node/agent/session';
import { ChatTurnBusyError } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import { parseBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import { narrowApprovalMode } from '@canopy/desktop-shared/lib/send-approval-narrowing';
import { withFirstSenderFacts } from '../agent-messaging/first-sender-facts';
import { runLiveAgentSend } from '../agent-messaging/live-agent-sends';
import {
  isChatLimitRefusal,
  passingRefusal,
  refusalReason,
  refusesApprovalMode,
} from '../agent-messaging/passing-refusals';
import {
  AgentSenderContextError,
  revalidateAgentSenderRequest,
  withAgentSenderAuthority,
} from '../agent-messaging/sender-context';
import {
  MainHostedPromptNotSentError,
  unsentMainHostedPrompt,
} from '../canopy-runtime/daemon-chat-provider-event-route';
import { daemonHostSendUnwired } from '../canopy-runtime/daemon-host-chat-send';
import { SERVICE_BUSY_SEND_MESSAGE } from '../canopy-runtime/service-overload-repeat';
import { saysServiceBusy } from '../lib/chat-send-refusals';
import { withCause } from '../lib/rebase-resolution-launch-error';
import { withMainHostedChatReads } from '../lib/chat-tabs-reader';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { ModelGatewayRefusedError } from '../lib/model-gateway-refusal';
import { LEGACY_PERSISTENT_EFFORT_REFUSAL } from '../remote-control/host/persistent-effort-compatibility';
import {
  assertChatPairingAuthorized,
  type ChatPairingCheck,
} from '../services/chat-dispatch-authorization';
import {
  automationRunEnded,
  runsAnotherTurn,
  sendWhenChatIsFree,
} from '../services/automation-chat-turns';
import { readStoredFields } from '../services/main-hosted-host-chat';
import {
  namesItsBots,
  runAsHostedBotAgentDelivery,
  ownRefusal,
  runAsHostedBotDelivery,
  type HostedBotDeliveryProgress,
} from './hosted-bot-turn';
import {
  deliverHostedBotMessage,
  readHostedBotChat,
  runsHostedBotMessage,
} from './hosted-bot-watcher';
import { readSessionChatScope } from '../services/session-chat-scope-reads';
import {
  isMessageLimitedToAsk,
  limitedToAsk,
} from '../automations/bot-schedule-access';
import { isAutomationOwnerRefusal } from './bot-automation-owner';

export const storedChoices: Parameters<typeof readHostedBotChat>[1] = async (
  target,
) => {
  const { stored, model } = await readStoredFields(target, [
    'pluginSelections',
    'deferredToolsAllowed',
    'modelConfig',
    'providerType',
    'sdkSessionId',
    'globalInstructionsSnapshot',
    'claudeForkSessionOnNextSend',
  ]);
  return { ...stored, settingsModel: model };
};

type HostedBotSend =
  | { readonly kind: 'routed' }
  | { readonly kind: 'refused'; readonly error: unknown };
export type HostedBotSendAnswer =
  | HostedBotSend
  | { readonly kind: 'unconfirmed'; readonly error: unknown }
  | { readonly kind: 'saved'; readonly error: unknown };

export class HostedBotSendUnconfirmedError extends Error {
  constructor(cause: unknown) {
    super('Whether the Bot got this message is not known.');
    this.name = 'HostedBotSendUnconfirmedError';
    withCause(this, cause);
  }
}

class HostedBotChatClosedError extends Error {
  constructor() {
    super('This chat was just closed. Nothing was sent.');
    this.name = 'HostedBotChatClosedError';
  }
}

async function isChatOpen({
  projectId,
  worktreeId,
  chatId,
}: ChatSendMessageRequest): Promise<boolean> {
  const { tabsFile } = await readSessionChatScope(projectId, worktreeId);
  return tabsFile.tabs.some(({ id }) => id === chatId);
}

const REFUSALS: ReadonlySet<string> = new Set([
  'HostedBotChatClosedError',
  'ChatTurnBusyError',
  'ChatSendAuthorizationRevokedError',
  'MainHostedPromptNotSentError',
  'MessageRefusedBeforeSaveError',
]);

const FIXED_TEXTS: ReadonlySet<string> = new Set([
  LEGACY_PERSISTENT_EFFORT_REFUSAL,
  SLACK_AMBIENT_UNAVAILABLE_REFUSAL,
]);

function reasonFor(error: unknown): string {
  if (error instanceof Error && FIXED_TEXTS.has(error.message))
    return error.message;
  if (error instanceof ModelGatewayRefusedError)
    return "The organization's settings on the host computer don't allow this chat's model. Nothing was sent.";
  return 'This Bot cannot take a message now. Nothing was sent.';
}

const unreadText = (error: unknown, otherwise: string): string =>
  saysServiceBusy(error) ? SERVICE_BUSY_SEND_MESSAGE : otherwise;

function mayHaveReached(request: ChatSendMessageRequest): boolean {
  const earlier = unsentMainHostedPrompt(request);
  return (
    earlier !== undefined && !(earlier instanceof MainHostedPromptNotSentError)
  );
}

function isRefusal(error: unknown): boolean {
  if (error instanceof CanopyOperationError)
    return !['unavailable', 'deadline_exceeded', 'internal'].includes(
      error.payload.kind,
    );
  return error instanceof Error && REFUSALS.has(error.name);
}

export async function sendHostedBotAgent(
  request: ChatSendMessageRequest,
  canCommit: ChatPairingCheck,
  dispatch: (request: ChatSendMessageRequest) => Promise<ChatSendMessageResult>,
): Promise<'applied' | 'already_applied'> {
  const progress: HostedBotDeliveryProgress = { saving: false };
  try {
    const chat = await readHostedBotChat(request, storedChoices).catch(
      (error: unknown): never => {
        throw daemonHostSendUnwired(
          unreadText(
            error,
            "This chat's settings cannot be read here yet. Nothing was sent.",
          ),
        );
      },
    );
    if (!chat) {
      if (!(await isChatOpen(request))) throw new HostedBotChatClosedError();
      throw daemonHostSendUnwired(
        'This chat cannot take a message now. Nothing was sent.',
      );
    }
    assertChatPairingAuthorized(canCommit);
    const message: ChatSendMessageRequest = { ...chat, ...request };
    return await runAsHostedBotAgentDelivery(
      message,
      canCommit,
      async () => {
        if (await runsHostedBotMessage(message)) return 'already_applied';
        const { disposition, refusedAuthDependencies } =
          await withMainHostedChatReads(message, () => dispatch(message));
        if (refusedAuthDependencies)
          throw canopyCapabilityUnavailableError(
            "This Bot's agent isn't signed in on the host computer. Nothing was sent.",
          );
        return disposition === 'already_accepted'
          ? 'already_applied'
          : 'applied';
      },
      progress,
    );
  } catch (error) {
    if (mayHaveReached(request)) throw new HostedBotSendUnconfirmedError(error);
    if (isRefusal(error)) throw error;
    if (progress.saving) throw new HostedBotSendUnconfirmedError(error);
    logMainProcessWarn("[bots] An outside agent's message was not sent", error);
    throw canopyCapabilityUnavailableError(reasonFor(error));
  }
}

const KEPT_SETTINGS = [
  'model',
  'providerType',
  'executionHarness',
  'planMode',
] as const satisfies readonly (keyof ChatSendMessageRequest)[];
type ChatSettings = Partial<ChatSendMessageRequest>;

const refusesChange = (): Error =>
  daemonHostSendUnwired(
    "This step changes the chat's model, effort or plan mode, which cannot be saved with a message on the background service yet. Nothing was sent.",
  );

function turnHarness({
  model,
  executionHarness,
  providerType,
}: ChatSettings): AgentProviderType | undefined {
  if (model === undefined) return undefined;
  return (
    executionHarness ??
    (getExecutionHarnessForModel(model) === providerType
      ? providerType
      : undefined)
  );
}

async function assertKeepsModelConfig(
  message: ChatSendMessageRequest,
  settings: ChatSettings,
): Promise<void> {
  if (message.turnOverride?.modelConfig === undefined) return;
  const harness = turnHarness(settings);
  if (harness === undefined)
    throw daemonHostSendUnwired(
      'This chat has not saved which model or agent it runs on, so a step cannot name its effort or speed on the background service yet. Nothing was sent.',
    );
  const { readPreferencesFile } = await import('../lib/preferences-store');
  const preferences = await readPreferencesFile().catch((): never => {
    throw daemonHostSendUnwired(
      "The default effort and speed cannot be read now, so this step's settings cannot be checked. Nothing was sent.",
    );
  });
  const resolved = (
    modelConfig: ChatSettings['modelConfig'],
    codexFastModeEnabled?: ChatSettings['codexFastModeEnabled'],
  ): ReturnType<typeof resolveProviderModelConfig> =>
    resolveProviderModelConfig(
      harness,
      {
        thinkingLevel:
          settings.thinkingLevel ?? preferences.appAdvisorThinkingLevel,
        modelConfig,
        codexFastModeEnabled,
      },
      preferences.providerModelConfigDefaults,
    );
  if (
    !isDeepStrictEqual(
      resolved(message.modelConfig),
      resolved(settings.modelConfig, settings.codexFastModeEnabled),
    )
  )
    throw refusesChange();
}

function assertCarriesOnlyWords(
  message: ChatSendMessageRequest,
  settings: ChatSettings,
): void {
  if (
    message.fileReferences?.length ||
    message.attachmentPaths?.length ||
    message.attachmentPromptContexts?.length
  )
    throw daemonHostSendUnwired(
      "A workflow's message with files cannot be sent to a Bot on the background service yet. Nothing was sent.",
    );
  if (message.inputMode === 'voice')
    throw daemonHostSendUnwired(
      'A dictated message cannot be sent to a Bot by a workflow on the background service yet. Nothing was sent.',
    );
  if (
    message.turnOverride?.resetRuntime ||
    KEPT_SETTINGS.some(
      (field) =>
        message.turnOverride?.[field] !== undefined &&
        !isDeepStrictEqual(
          message[field],
          settings[field] ?? (field === 'planMode' ? false : undefined),
        ),
    )
  )
    throw refusesChange();
}

async function deliverOrRepeat(
  progress: HostedBotDeliveryProgress,
  deliver: () => Promise<void>,
): Promise<void> {
  for (let repeated = false; ; repeated = true)
    try {
      return await deliver();
    } catch (error) {
      if (progress.handedOff) return;
      if (repeated || !progress.unanswered) throw error;
      logMainProcessWarn(
        "[bots] The answer for a message to a Bot's chat was lost; asking again",
        error,
      );
    }
}

const waitsForBackgroundWork = (
  { projectId, worktreeId, chatId }: ChatSendMessageRequest,
  error: unknown,
): boolean =>
  refusalReason(error) === 'host_send_unwired' &&
  chatHasNativeBackgroundWork(projectId, worktreeId, chatId);

export async function sendHostedBotWorkflow(
  message: ChatSendMessageRequest,
  settings: ChatSettings,
  assertCurrent: () => void,
): Promise<HostedBotSendAnswer> {
  const progress: HostedBotDeliveryProgress = {
    saving: false,
    beforeSave: (): Promise<void> => assertChoicesHold(message),
  };
  const send = async (): Promise<void> => {
    const chat = await readHostedBotChat(message, () =>
      Promise.resolve({}),
    ).catch((error: unknown): never => {
      throw daemonHostSendUnwired(
        unreadText(
          error,
          "This chat's settings cannot be read here yet. Nothing was sent.",
        ),
      );
    });
    if (!chat)
      throw daemonHostSendUnwired(
        'This chat cannot take a message from a workflow now. Nothing was sent.',
      );
    const asked: ChatSendMessageRequest = {
      ...withFirstSenderFacts(message),
      approvalMode: narrowApprovalMode(
        chat.approvalMode ?? 'ask',
        message.approvalMode,
      ),
    };
    const narrowed = (await isMessageLimitedToAsk(message))
      ? limitedToAsk(asked)
      : asked;
    await deliverOrRepeat(progress, () =>
      runAsHostedBotDelivery(
        'workflow',
        narrowed,
        () =>
          withAgentSenderAuthority(
            narrowed,
            () => deliverHostedBotMessage(narrowed),
            revalidateAgentSenderRequest,
          ),
        progress,
        assertCurrent,
      ),
    );
  };
  try {
    assertCarriesOnlyWords(message, settings);
    await assertKeepsModelConfig(message, settings);
    if (message.automationDispatch)
      await sendWhenChatIsFree(
        message,
        {
          isBusy: (error) =>
            !progress.saving &&
            !isAutomationOwnerRefusal(error) &&
            !refusesApprovalMode(error) &&
            !(error instanceof AgentSenderContextError) &&
            (error instanceof ChatTurnBusyError ||
              refusalReason(error) === 'agent_send_queue_unserved' ||
              runsAnotherTurn(message) ||
              waitsForBackgroundWork(message, error)),
          assertWanted: () => {
            assertCurrent();
            if (automationRunEnded(message))
              throw daemonHostSendUnwired(
                'This automation’s run ended first. Nothing was sent.',
              );
          },
        },
        send,
      );
    else await send();
  } catch (error) {
    if (message.automationDispatch && progress.savedUnstarted?.())
      return { kind: 'saved', error };
    if (progress.saving) return { kind: 'unconfirmed', error };
    return { kind: 'refused', error: ownRefusal(error, progress) };
  }
  return { kind: 'routed' };
}

const cannotRecordBots = (): Error =>
  canopyCapabilityUnavailableError(
    'This message was started by a Bot, which the background service cannot record yet. Nothing was sent.',
  );

const settingsUnread = (error: unknown): Error =>
  passingRefusal(
    unreadText(
      error,
      "This chat's settings cannot be read here yet. Nothing was sent.",
    ),
    'chat_settings_unread',
  );

async function assertChoicesHold(
  message: ChatSendMessageRequest,
): Promise<void> {
  const now = await storedChoices(message).catch((error: unknown): never => {
    throw settingsUnread(error);
  });
  if (
    (now.deferredToolsAllowed !== false) !==
      (message.deferredToolsAllowed !== false) ||
    (message.turnOverride?.pluginSelections === undefined &&
      !isDeepStrictEqual(
        structuredClone(now.pluginSelections),
        structuredClone(message.pluginSelections),
      ))
  )
    throw passingRefusal(
      "This chat's tools or plugins were changed just now. Nothing was sent.",
      'chat_settings_changed',
    );
}

function agentRefusal(error: unknown, startedByBots: boolean): unknown {
  if (isChatLimitRefusal(error)) return error;
  const reason = refusalReason(error);
  if (reason === 'agent_send_queue_unserved') return new ChatTurnBusyError();
  return reason === 'host_state_unwired' && startedByBots
    ? cannotRecordBots()
    : error;
}

export async function sendHostedBotCanopyAgent(
  request: ChatSendMessageRequest,
  assertCurrent: () => void,
): Promise<HostedBotSendAnswer> {
  let choicesHold = (): Promise<void> => Promise.resolve();
  const progress: HostedBotDeliveryProgress = {
    saving: false,
    beforeSave: (): Promise<void> => choicesHold(),
  };
  const startedBy = parseBotModeOrigins(
    request.agentSenderProvenance?.botModeOrigins,
  );
  try {
    if (!namesItsBots(request.agentSenderProvenance)) throw cannotRecordBots();
    const chat = await readHostedBotChat(request, storedChoices).catch(
      (error: unknown): never => {
        if (error instanceof Error && 'outcome' in error)
          throw settingsUnread(error);
        throw daemonHostSendUnwired(
          unreadText(
            error,
            "This chat's settings cannot be read here. Nothing was sent.",
          ),
        );
      },
    );
    if (!chat)
      throw daemonHostSendUnwired(
        'This chat cannot take a message from an agent now. Nothing was sent.',
      );
    const message: ChatSendMessageRequest = {
      ...chat,
      ...withFirstSenderFacts(request),
      approvalMode: narrowApprovalMode(
        chat.approvalMode ?? 'ask',
        request.approvalMode,
      ),
    };
    choicesHold = (): Promise<void> => assertChoicesHold(message);
    await deliverOrRepeat(progress, () =>
      runAsHostedBotDelivery(
        'canopy-agent',
        message,
        () =>
          withAgentSenderAuthority(
            message,
            () =>
              runLiveAgentSend(message, () => deliverHostedBotMessage(message)),
            revalidateAgentSenderRequest,
          ),
        progress,
        assertCurrent,
      ),
    );
  } catch (error) {
    if (progress.saving) return { kind: 'unconfirmed', error };
    return {
      kind: 'refused',
      error: agentRefusal(
        ownRefusal(error, progress),
        startedBy.kind === 'set' && startedBy.origins.length > 0,
      ),
    };
  }
  return { kind: 'routed' };
}
