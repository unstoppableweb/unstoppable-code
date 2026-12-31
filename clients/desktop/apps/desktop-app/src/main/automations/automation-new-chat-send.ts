import type {
  ChatCommand,
  ChatCommandResult,
} from '@canopy/desktop-shared/types';
import { agentChatCreationDispatchOptions } from '../agent-messaging/creation-orchestration';
import {
  resolveBotEffectTarget,
  runNonBotEffect,
} from '../bots/bot-effect-admission';
import type { ChatSendRouteFacts } from '../canopy-runtime/chat-send-route-facts';
import { dispatchTrustedChatCommand } from '../canopy-runtime/core-chat-command-adapter';
import { isLostReply } from '../canopy-runtime/daemon-chat-send-launch';
import { takeRouteNote } from '../lib/chat-send-refusals';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { withStoredSendSettings } from '../lib/stored-send-settings';
import { waitForWorktreeGitSetup } from '../lib/worktree-git-setup';
import { resolveBackgroundChatPluginSelections } from '../plugins/global-plugin-overlay';
import { readTaskChatTargets } from '../project-discovery/runtime-state';
import type { ChatSendBeforeCommitCheck } from '../services/chat-dispatch-authorization';
import { isReusableEmptyChat } from '../services/chat-service';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import {
  automationStaysInMain,
  routedStaysInMain,
  sendAutomationInCoreDaemon,
} from './automation-chat-send';

type AutomationChatRequest = Parameters<typeof sendAutomationInCoreDaemon>[0];
type NamedRequest = AutomationChatRequest & { readonly chatId: string };
type SendOptions = Parameters<typeof sendAutomationInCoreDaemon>[1];
type ChatFacts = Parameters<typeof sendAutomationInCoreDaemon>[2];

type SendInApp = (options: SendOptions) => Promise<{ chatId: string }>;

export interface AutomationNewChat {
  readonly chatId: string;
  readonly createCommandId: string;
  readonly inNewWorktree: boolean;
}

const refusedFirstMessages = new WeakSet<object>();
const removedNewChats = new WeakSet<object>();

const isMarked = (marked: WeakSet<object>, error: unknown): boolean =>
  typeof error === 'object' && error !== null && marked.has(error);

export function isRefusedFirstMessage(error: unknown): boolean {
  return isMarked(refusedFirstMessages, error);
}

export function isNewChatRemoved(error: unknown): boolean {
  return isMarked(removedNewChats, error);
}

async function dispatch(
  { projectId, worktreeId, preserveActiveTab }: NamedRequest,
  commandId: string,
  command: ChatCommand,
  beforeCommit?: ChatSendBeforeCommitCheck,
): Promise<ChatCommandResult> {
  const options = agentChatCreationDispatchOptions({
    preserveActiveTab: preserveActiveTab === true ? true : undefined,
    ...(beforeCommit && { beforeCommit }),
  });
  if (!options) throw new Error('Chat command dispatch is unavailable.');
  const effect = resolveBotEffectTarget({ projectId });
  if (effect.kind !== 'non_bot')
    throw new Error('A schedule cannot start a Bot chat here.');
  return runNonBotEffect(effect.target, () =>
    dispatchTrustedChatCommand(
      { schemaVersion: 1, commandId, projectId, worktreeId, command },
      options,
    ),
  );
}

async function onceMoreIfLost<Result>(
  attempt: () => Promise<Result>,
): Promise<Result> {
  try {
    return await attempt();
  } catch (error) {
    if (!isLostReply(error)) throw error;
    return attempt().catch(() => {
      throw error;
    });
  }
}

async function starterOf({
  projectId,
  worktreeId,
  chatId,
}: NamedRequest): Promise<string | undefined> {
  const { tabCount, targets } = await readTaskChatTargets(
    projectId,
    worktreeId,
  );
  const [only] = targets;
  return tabCount === 1 &&
    only?.acceptsInput === true &&
    only.chatId !== chatId &&
    isReusableEmptyChat(only.reuse)
    ? only.chatId
    : undefined;
}

async function createChat(
  request: NamedRequest,
  createCommandId: string,
  starter: string | undefined,
  beforeCommit: ChatSendBeforeCommitCheck | undefined,
): Promise<void> {
  const setup = await waitForWorktreeGitSetup(
    request.projectId,
    request.worktreeId,
  );
  if (setup !== undefined && setup !== 'ready')
    throw new Error(
      `Couldn't send the message because Git setup ${setup === 'failed' ? 'failed' : 'was cancelled'}.`,
    );
  const createTab: Extract<ChatCommand, { type: 'chat.create_tab' }> = {
    type: 'chat.create_tab',
    tabId: request.chatId,
    providerType: request.providerType,
    model: request.model,
    modelConfig: request.modelConfig,
    approvalMode: request.approvalMode,
    interfaceMode: request.interfaceMode,
    selectedRepoId: request.selectedRepoId,
    deferredToolsAllowed: request.deferredToolsAllowed,
    ...(request.planMode && { planMode: true }),
    ...(request.pluginSelections && {
      pluginSelections: request.pluginSelections,
    }),
  };
  if (starter !== undefined)
    await onceMoreIfLost(() =>
      dispatch(
        request,
        `${createCommandId}:starter`,
        {
          type: 'chat.close_tab',
          tabId: starter,
          mode: 'discard_empty',
          replacementTab: createTab,
        },
        beforeCommit,
      ),
    );
  const created = await onceMoreIfLost(() =>
    dispatch(request, createCommandId, createTab, beforeCommit),
  );
  if (
    (created.outcome !== 'applied' && created.outcome !== 'already_applied') ||
    created.entityId !== request.chatId
  )
    throw new Error(created.reason ?? 'The new chat could not be created.');
}

async function discardEmptyChat(
  request: NamedRequest,
  createCommandId: string,
): Promise<boolean> {
  try {
    const { outcome } = await onceMoreIfLost(() =>
      dispatch(request, `${createCommandId}:discard`, {
        type: 'chat.close_tab',
        tabId: request.chatId,
        mode: 'discard_empty',
      }),
    );
    return outcome === 'applied' || outcome === 'already_applied';
  } catch (error) {
    logMainProcessWarn(
      `[automations] Could not check whether chat ${request.chatId} was left empty:`,
      error,
    );
    return false;
  }
}

async function startsInDaemon(
  request: NamedRequest,
  executionContext: string,
): Promise<boolean> {
  const routed = await withStoredSendSettings<
    NamedRequest & ChatSendRouteFacts
  >({ ...request, initiationSource: 'automation' }, { sender: 'schedule' });
  takeRouteNote(routed);
  return (await routedStaysInMain(routed, executionContext)) === undefined;
}

async function factsForDaemon(
  named: NamedRequest,
  { executionContext }: SendOptions,
  facts: ChatFacts,
): Promise<ChatFacts | undefined> {
  if (
    isChatStateConstructionAdmitted() ||
    automationStaysInMain(named, facts) !== undefined ||
    !(await startsInDaemon(named, executionContext))
  )
    return undefined;
  const { projectId, worktreeId, chatId } = named;
  const known: ChatFacts = {
    ...facts,
    pluginsInUse: await resolveBackgroundChatPluginSelections(
      facts.pluginsInUse,
      { projectId, worktreeId, chatId, accountResolution: 'unattended' },
    ),
  };
  return automationStaysInMain(named, known) === undefined ? known : undefined;
}

const markable = (error: unknown): object =>
  typeof error === 'object' && error !== null ? error : {};

async function sendFromApp(
  sendInApp: SendInApp,
  options: SendOptions,
  discardNewChat?: () => Promise<boolean>,
): Promise<{ chatId: string }> {
  let handedOver = false;
  try {
    return await sendInApp({
      ...options,
      getWindow: () => {
        handedOver = true;
        return options.getWindow?.() ?? null;
      },
      onTurnAccepted: (sessionDisposed) => {
        handedOver = true;
        options.onTurnAccepted?.(sessionDisposed);
      },
    });
  } catch (error) {
    if (handedOver || isLostReply(error)) throw error;
    refusedFirstMessages.add(markable(error));
    if (await discardNewChat?.()) removedNewChats.add(markable(error));
    throw error;
  }
}

export function startAutomationChatInCoreDaemon(
  request: AutomationChatRequest,
  options: SendOptions,
  facts: ChatFacts,
  newChat: AutomationNewChat,
): Promise<{ chatId: string } | undefined>;
export function startAutomationChatInCoreDaemon(
  request: AutomationChatRequest,
  options: SendOptions,
  facts: ChatFacts,
  newChat: AutomationNewChat,
  sendInApp: SendInApp,
): Promise<{ chatId: string }>;
export async function startAutomationChatInCoreDaemon(
  request: AutomationChatRequest,
  options: SendOptions,
  facts: ChatFacts,
  { chatId, createCommandId, inNewWorktree }: AutomationNewChat,
  sendInApp?: SendInApp,
): Promise<{ chatId: string } | undefined> {
  const named: NamedRequest = { ...request, chatId };
  let known: ChatFacts | undefined;
  try {
    known = await factsForDaemon(named, options, facts);
  } catch (error) {
    if (!isLostReply(error)) refusedFirstMessages.add(markable(error));
    throw error;
  }
  if (!known) return sendInApp && sendFromApp(sendInApp, options);
  let left = false;
  let sent: { chatId: string } | undefined;
  let starter: string | undefined;
  const beforeCommit = (): void => {
    options.beforeCommit?.();
    left = true;
  };
  try {
    if (inNewWorktree) starter = await starterOf(named);
    await createChat(named, createCommandId, starter, options.beforeCommit);
    sent = await sendAutomationInCoreDaemon(
      named,
      { ...options, beforeCommit },
      known,
    );
  } catch (error) {
    const { isDefiniteOperationRefusal } =
      await import('../agent-messaging/send-orchestration');
    const mayHaveSent =
      isLostReply(error) || (left && !isDefiniteOperationRefusal(error));
    const failure = markable(error);
    if (!mayHaveSent) refusedFirstMessages.add(failure);
    if (
      starter === undefined &&
      (await discardEmptyChat(named, createCommandId))
    )
      removedNewChats.add(failure);
    throw error;
  }
  if (sent || !sendInApp) return sent;
  return sendFromApp(
    sendInApp,
    options,
    starter === undefined
      ? () => discardEmptyChat(named, createCommandId)
      : undefined,
  );
}
