import { HOSTED_BACKGROUND_WORK_REFUSAL } from '@canopy/protocol/remote-control/channels';
import {
  chatHasNativeBackgroundWork,
  getSession,
  getSessionAiCreditsRoutedState,
  getSessionRecreateReasons,
  getSessionTurnSettings,
  isSessionAccountProxyRouted,
} from '@canopy/core-runtime/node/agent/session';
import type {
  ChatSendMessageRequest,
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { clampToLiveApprovalMode } from '../approvals/live-approval-modes';
import {
  readHostedTurnSettings,
  type HostedTurnField,
} from '../canopy-runtime/daemon-chat-hosted-turn-settings';
import { refuseUnreadTabFields } from '../canopy-runtime/daemon-chat-tab-fields';
import { daemonHostSendUnwired } from '../canopy-runtime/daemon-host-chat-send';
import { SERVICE_BUSY_SEND_MESSAGE } from '../canopy-runtime/service-overload-repeat';
import { resolvePersistedApprovalMode } from '../lib/approval-mode-resolution';
import {
  billedProviderFor,
  effectiveTabAiCreditsRouting,
} from '../agents/effective-ai-credits-routing';
import { withMainHostedChatReads } from '../lib/chat-tabs-reader';
import { needsPerson, passes } from '../lib/resume-chat-reads';
import type { buildTrustedAutoResume } from '../lib/trusted-auto-resume';
import {
  DiscoveryError,
  TaskChatSettingsUnservedError,
} from '@canopy/core-runtime/node/chat/host/turn-edges/discovery-errors';
import { readSessionChatScope } from './session-chat-scope-reads';

interface HostChatTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface MainHostedHostChat {
  readonly tab: PersistedChatTab;
  readonly options: Partial<ChatSendMessageRequest>;
}

function settingsUnread(serviceBusy = false): Error {
  return daemonHostSendUnwired(
    serviceBusy
      ? SERVICE_BUSY_SEND_MESSAGE
      : "This chat's settings cannot be read here yet. Send it a message first.",
  );
}

function liveBilling(
  { projectId, worktreeId, chatId }: HostChatTarget,
  providerType: ChatSendMessageRequest['providerType'],
): Pick<ChatSendMessageRequest, 'subscriptionBillingOverride'> {
  if (providerType && providerType !== 'claude' && providerType !== 'codex')
    return {};
  if (isSessionAccountProxyRouted(projectId, worktreeId, chatId)) return {};
  const routed = getSessionAiCreditsRoutedState(projectId, worktreeId, chatId);
  if (routed === undefined) throw settingsUnread();
  return routed ? {} : { subscriptionBillingOverride: true };
}

export function hasMainHostedLiveSession({
  projectId,
  worktreeId,
  chatId,
}: HostChatTarget): boolean {
  return (
    !!getSessionTurnSettings(projectId, worktreeId, chatId) &&
    !!getSession(projectId, worktreeId, chatId)
  );
}

const STORED_CHOICES = ['pluginSelections', 'deferredToolsAllowed'] as const;

export async function readStoredFields<Field extends HostedTurnField>(
  target: HostChatTarget,
  fields: readonly Field[],
): Promise<{
  readonly stored: Pick<PersistedChatTab, Field>;
  readonly model?: string | null;
}> {
  const read = await readHostedTurnSettings(target);
  if (read.status !== 'read')
    throw passes(settingsUnread(read.status === 'unread' && read.busy));
  if (
    fields.some(
      (field) =>
        !read.answered.includes(field) || read.unreadable.includes(field),
    )
  )
    throw settingsUnread();
  return read;
}

async function storedChoices(
  target: HostChatTarget,
): Promise<Pick<PersistedChatTab, (typeof STORED_CHOICES)[number]>> {
  const {
    stored: { pluginSelections, deferredToolsAllowed },
  } = await readStoredFields(target, STORED_CHOICES);
  return { pluginSelections, deferredToolsAllowed };
}

export async function readMainHostedHostChat(
  target: HostChatTarget,
): Promise<MainHostedHostChat | undefined> {
  const { projectId, worktreeId, chatId } = target;
  const { tabsFile } = await readSessionChatScope(projectId, worktreeId);
  const row = tabsFile.tabs.find(
    (tab) => tab.id === chatId && (tab.kind ?? 'chat') === 'chat',
  );
  if (!row || row.readOnly) return undefined;
  const tab = refuseUnreadTabFields(row);
  const live = getSessionTurnSettings(projectId, worktreeId, chatId);
  const session = getSession(projectId, worktreeId, chatId);
  const changed = getSessionRecreateReasons(projectId, worktreeId, chatId);
  const differs = <T>(stored: T | undefined, ran: T | undefined): boolean =>
    stored !== undefined && ran !== undefined && stored !== ran;
  if (
    !live ||
    !session ||
    changed.some((reason) => reason !== 'stop' && reason !== 'plugins') ||
    (changed.includes('plugins') &&
      chatHasNativeBackgroundWork(projectId, worktreeId, chatId)) ||
    differs(tab.providerType, live.providerType) ||
    differs(tab.executionHarness, live.executionHarness)
  )
    throw needsPerson(settingsUnread());
  const stored = await storedChoices(target);
  const providerType = tab.providerType ?? live.providerType;
  const model = tab.model ?? live.model;
  const ranModel = live.model === undefined || live.model === model;
  const thinkingLevel =
    tab.thinkingLevel ?? (ranModel ? live.thinkingLevel : undefined);
  const sdkSessionId = session.getProviderSessionId?.();
  return {
    tab,
    options: {
      ...(providerType && { providerType }),
      executionHarness: tab.executionHarness ?? live.executionHarness,
      ...(model && { model }),
      ...(thinkingLevel && { thinkingLevel }),
      ...(ranModel &&
        live.modelConfig && {
          modelConfig: {
            ...live.modelConfig,
            ...(thinkingLevel && { thinkingLevel }),
          },
        }),
      ...(ranModel &&
        live.codexFastModeEnabled !== undefined && {
          codexFastModeEnabled: live.codexFastModeEnabled,
        }),
      planMode: tab.planMode ?? live.planMode,
      interfaceMode: tab.interfaceMode,
      ...stored,
      codexProposalMode: live.codexProposalMode,
      selectedRepoId: live.selectedRepoId,
      ...(sdkSessionId && { sdkSessionId }),
      ...liveBilling(target, providerType),
      approvalMode: await resolvePersistedApprovalMode(
        projectId,
        worktreeId,
        clampToLiveApprovalMode(
          projectId,
          worktreeId,
          chatId,
          tab.approvalMode,
        ),
      ),
    },
  };
}

function billing(
  routing: PersistedChatTab['aiCreditsRouting'],
  providerType: PersistedChatTab['providerType'],
  executionHarness: PersistedChatTab['executionHarness'],
): Pick<ChatSendMessageRequest, 'aiCreditsRouting'> {
  const aiCreditsRouting = effectiveTabAiCreditsRouting(
    routing,
    billedProviderFor(providerType, executionHarness),
  );
  return aiCreditsRouting ? { aiCreditsRouting } : {};
}

export const BACKGROUND_WORK_RUNS = HOSTED_BACKGROUND_WORK_REFUSAL;
export const STORED_SESSION_UNREAD =
  "This chat's session cannot be read from the background service yet, so its reply was not continued. Nothing was sent.";
export const STORED_SESSION_NONE =
  'This chat has no saved session of its agent to continue, so its reply was not continued. Nothing was sent.';
export const STORED_HISTORY_OWED =
  "This chat's earlier messages cannot be carried into a new session yet.";

const STORED_SESSION_FIELDS = new Set<string>([
  'providerType',
  'sdkSessionId',
  'codexReconstructionSeedId',
  'providerSwitchSeedPending',
  'pluginSelections',
  'aiCreditsRouting',
  'subscriptionBillingOverride',
]);

export async function readMainHostedStoredChat(
  target: HostChatTarget,
): Promise<MainHostedHostChat | undefined> {
  const { projectId, worktreeId, chatId } = target;
  const { tabsFile } = await readSessionChatScope(projectId, worktreeId);
  const row = tabsFile.tabs.find(
    (tab) => tab.id === chatId && (tab.kind ?? 'chat') === 'chat',
  );
  if (!row || row.readOnly) return undefined;
  const tab = refuseUnreadTabFields(row);
  const read = await readHostedTurnSettings(target);
  if (read.status === 'missing') return undefined;
  if (read.status !== 'read')
    throw passes(
      daemonHostSendUnwired(
        read.busy ? SERVICE_BUSY_SEND_MESSAGE : STORED_SESSION_UNREAD,
      ),
    );
  const { stored, unreadable } = read;
  if (unreadable.some((field) => STORED_SESSION_FIELDS.has(field)))
    throw daemonHostSendUnwired(STORED_SESSION_UNREAD);
  if (stored.providerSwitchSeedPending === true)
    throw daemonHostSendUnwired(STORED_HISTORY_OWED);
  const providerType = tab.providerType ?? stored.providerType;
  const namesNoSession =
    stored.sdkSessionId === undefined &&
    stored.codexReconstructionSeedId === undefined;
  if (namesNoSession && !read.answered.includes('sdkSessionId'))
    throw daemonHostSendUnwired(STORED_SESSION_UNREAD);
  if (
    namesNoSession ||
    (stored.providerType !== undefined &&
      providerType !== undefined &&
      stored.providerType !== providerType)
  )
    throw daemonHostSendUnwired(STORED_SESSION_NONE);
  const executionHarness = tab.executionHarness;
  const model = tab.model;
  const thinkingLevel = tab.thinkingLevel;
  return {
    tab,
    options: {
      ...(providerType && { providerType }),
      ...(executionHarness && { executionHarness }),
      ...(model && { model }),
      ...(thinkingLevel && { thinkingLevel }),
      ...(stored.modelConfig && {
        modelConfig: {
          ...stored.modelConfig,
          ...(thinkingLevel && { thinkingLevel }),
        },
      }),
      ...(stored.codexFastModeEnabled !== undefined && {
        codexFastModeEnabled: stored.codexFastModeEnabled,
      }),
      planMode: tab.planMode,
      interfaceMode: tab.interfaceMode,
      ...(stored.pluginSelections && {
        pluginSelections: stored.pluginSelections,
      }),
      ...billing(stored.aiCreditsRouting, providerType, executionHarness),
      ...(stored.subscriptionBillingOverride !== undefined && {
        subscriptionBillingOverride: stored.subscriptionBillingOverride,
      }),
      approvalMode: await resolvePersistedApprovalMode(
        projectId,
        worktreeId,
        clampToLiveApprovalMode(
          projectId,
          worktreeId,
          chatId,
          tab.approvalMode,
        ),
      ),
    },
  };
}

export async function assertKeepsBackgroundWork(
  { projectId, worktreeId, chatId }: HostChatTarget,
  options: Partial<ChatSendMessageRequest>,
): Promise<void> {
  if (!chatHasNativeBackgroundWork(projectId, worktreeId, chatId)) return;
  const { decideTurnSessionReuse, holdsForBackgroundWork } =
    await import('../lib/turn-session-reuse');
  const request = {
    ...options,
    projectId,
    worktreeId,
    chatId,
    userMessageId: '',
    text: '',
  };
  const decision = await withMainHostedChatReads(request, () =>
    decideTurnSessionReuse(request),
  ).catch(() => undefined);
  if (!decision || holdsForBackgroundWork(request, decision))
    throw passes(daemonHostSendUnwired(BACKGROUND_WORK_RUNS));
}

export async function readHostSendChat(
  target: HostChatTarget,
): Promise<MainHostedHostChat | undefined> {
  const { projectId, worktreeId, chatId } = target;
  const {
    ExistingTabDispatchTargetNotFoundError,
    readExistingTabDispatch,
    TARGET_CHAT_READONLY_MESSAGE,
  } = await import('./chat-service');
  try {
    const { tab, options } = await readExistingTabDispatch(
      projectId,
      worktreeId,
      chatId,
    );
    const chat = {
      tab,
      options: {
        ...options,
        approvalMode: await resolvePersistedApprovalMode(
          projectId,
          worktreeId,
          clampToLiveApprovalMode(
            projectId,
            worktreeId,
            chatId,
            tab.approvalMode,
          ),
        ),
      },
    };
    await assertKeepsBackgroundWork(target, chat.options);
    return chat;
  } catch (error) {
    if (
      error instanceof ExistingTabDispatchTargetNotFoundError ||
      (error instanceof Error && error.message === TARGET_CHAT_READONLY_MESSAGE)
    )
      return undefined;
    if (!(error instanceof DiscoveryError)) throw error;
    try {
      return await readMainHostedHostChat(target);
    } catch (refusal) {
      throw error instanceof TaskChatSettingsUnservedError ? refusal : error;
    }
  }
}

export function assertPageHoldsWholeMessage(
  messages: readonly PersistedChatMessage[],
  prompt: ReturnType<typeof buildTrustedAutoResume>,
): void {
  if (!prompt.resendsUserMessage) return;
  const message = messages.find(
    ({ id }) => id === prompt.autoResume.resumesUserMessageId,
  );
  if (
    prompt.fileReferences?.length ||
    (message && Reflect.get(message, 'hasAttachments') === true)
  )
    throw daemonHostSendUnwired(
      'This message has files that cannot be sent again from here. Send it again in the chat.',
    );
  if (message?.blocks.some((block) => block.type === 'text' && block.textRef))
    throw daemonHostSendUnwired(
      'This message is too long to send again from here. Send it again in the chat.',
    );
}

interface TranscriptPart {
  readonly messages: readonly PersistedChatMessage[];
  readonly before?: number;
}

export async function readMainHostedChatPage(
  { projectId, worktreeId, chatId }: HostChatTarget,
  before?: number,
): Promise<TranscriptPart> {
  const { getActiveDesktopRuntimeIfAccepting } =
    await import('../canopy-runtime/desktop-runtime');
  const port = getActiveDesktopRuntimeIfAccepting()?.daemonChatStatePort;
  if (!port?.getTranscriptPage) throw settingsUnread();
  return port.getTranscriptPage({
    projectId,
    worktreeId,
    chatId,
    ...(before !== undefined && { before }),
  });
}

export async function readMainHostedChatTail(
  target: HostChatTarget,
): Promise<readonly PersistedChatMessage[]> {
  return (await readMainHostedChatPage(target)).messages;
}

export async function mainHostedChatHas(
  target: HostChatTarget,
  messageId: string,
): Promise<boolean> {
  let before: number | undefined;
  for (;;) {
    const page = await readMainHostedChatPage(target, before);
    if (page.messages.some(({ id }) => id === messageId)) return true;
    if (page.before === undefined) return false;
    if (before !== undefined && page.before >= before) throw settingsUnread();
    before = page.before;
  }
}
