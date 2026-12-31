import { buildChatSessionKey } from '@canopy/core-runtime/node/agent/session';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  isSameWorkspaceContext,
  parseWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  passingRefusal,
  refusalReason,
} from '../agent-messaging/passing-refusals';
import { recordedBotChatOwner } from '../bots/bot-chat-owner';
import {
  BOT_BILLING_CHOICE_DAMAGED,
  storedPayerChoice,
} from '../bots/bot-payer';
import {
  BOT_CHAT_PAYER_UNREAD,
  botChatPayer,
} from '../canopy-runtime/app-named-payer';
import { SERVICE_BUSY_SEND_MESSAGE } from '../canopy-runtime/service-overload-repeat';
import { saysServiceBusy } from '../lib/chat-send-refusals';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { MessageRefusedBeforeSaveError } from '../lib/message-refusal';
import type { BotTurnSelection } from './bot-turn-selection';

export const BOT_CHAT_OWNER_UNREAD =
  "Whose work this Bot's chat is couldn't be read, so nobody can say who pays for it. Nothing was sent.";
export const ORGANIZATION_CANNOT_PAY =
  "This organization's credits can't pay for this message, and no personal account is used instead. Nothing was sent.";

export const AUTOMATION_OWNER_DIFFERS =
  "This automation runs for another account or organization than this Bot's chat does. Nothing was sent. Start a new chat with the Bot for this automation.";

const OWNER_REFUSALS: ReadonlySet<unknown> = new Set([
  'automation_owner_differs',
  'automation_owner_unread',
  'bot_owner_unread',
]);

export const isAutomationOwnerRefusal = (error: unknown): boolean =>
  OWNER_REFUSALS.has(refusalReason(error));

const ownerDiffers = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'failed_precondition',
    message: AUTOMATION_OWNER_DIFFERS,
    details: { reason: 'automation_owner_differs', effects: 'none' },
    retry: { kind: 'never' },
  });

export const withOwnerAdvice = (error: unknown): unknown =>
  refusalReason(error) === 'automation_owner_differs' ? ownerDiffers() : error;

function unread(message: string, error: unknown): CanopyOperationError {
  logMainProcessWarn("[bots] An automation's message was not sent", {
    message,
    error: error instanceof Error ? error.name : 'unknown',
  });
  return passingRefusal(
    saysServiceBusy(error) ? SERVICE_BUSY_SEND_MESSAGE : message,
    'chat_settings_unread',
  );
}

async function isNewChat({
  projectId,
  worktreeId,
  chatId,
}: ChatSendMessageRequest): Promise<boolean> {
  const [
    { readSessionChatScope },
    { isChatCountedEmpty, isDaemonSnapshotTab },
  ] = await Promise.all([
    import('../services/session-chat-scope-reads'),
    import('../canopy-runtime/daemon-chat-tab-fields'),
  ]);
  const { tabsFile } = await readSessionChatScope(projectId, worktreeId);
  const tab = tabsFile.tabs.find(({ id }) => id === chatId);
  if (!tab) throw new Error('This chat is not stored.');
  return isDaemonSnapshotTab(tab)
    ? isChatCountedEmpty(tab)
    : (tab.transcript?.messageCount ?? tab.messages.length) === 0;
}

async function assertSameOwner(
  request: ChatSendMessageRequest,
  owner: WorkOwner | null,
): Promise<void> {
  let same: boolean;
  try {
    const recorded = await recordedBotChatOwner(request);
    same =
      owner !== null &&
      (recorded
        ? isSameWorkspaceContext(owner, recorded)
        : owner.kind === 'personal' || (await isNewChat(request)));
  } catch (error) {
    throw unread(BOT_CHAT_OWNER_UNREAD, error);
  }
  if (!same) throw ownerDiffers();
}

async function paidAsChosen(
  request: ChatSendMessageRequest,
  agent: 'claude' | 'codex',
  model: string,
): Promise<boolean> {
  const { projectId, worktreeId, chatId } = request;
  const stored = await storedPayerChoice(request);
  if (stored === 'damaged')
    throw new MessageRefusedBeforeSaveError(BOT_BILLING_CHOICE_DAMAGED);
  if (typeof stored === 'string')
    throw new Error("The chat's billing choice is unread.");
  const [
    { resolveAiCreditsRoutingDecision, routingAttemptOf },
    { hasUserSuppliedProviderCredential },
    { isProviderNativelyAuthenticatedForRouting },
    { accountProxyChatUsesNativeSignIn, prepareAccountProxyChatRoutes },
  ] = await Promise.all([
    import('../agents/ai-credits-routing'),
    import('../agents/user-supplied-credential'),
    import('../auth/provider-auth-state'),
    import('../account-proxy/chat-pins-lazy'),
  ]);
  if ((await botChatPayer(request, agent, model, stored)) !== 'subscription')
    return true;
  await prepareAccountProxyChatRoutes(agent);
  const decision = await resolveAiCreditsRoutingDecision(
    stored.aiCreditsRouting,
    agent,
    () =>
      isProviderNativelyAuthenticatedForRouting(agent, 'bot-automation-owner'),
    stored.subscriptionBillingOverride === true ||
      accountProxyChatUsesNativeSignIn(
        agent,
        buildChatSessionKey(projectId, worktreeId, chatId),
      ),
  );
  if (decision.kind === 'native') return true;
  const attempt = routingAttemptOf(decision);
  return (
    (attempt === null || attempt.reason === 'no-native-auth') &&
    hasUserSuppliedProviderCredential(agent, projectId)
  );
}

async function assertOrganizationPays(
  request: ChatSendMessageRequest,
  { model, providerType, executionHarness }: BotTurnSelection,
): Promise<void> {
  const [{ assertAutomationPaid }, { modelPaidFor }] = await Promise.all([
    import('../services/automation-send-payer'),
    import('../canopy-runtime/agent-chat-route'),
  ]);
  await assertAutomationPaid(
    { ...request, model: await modelPaidFor(model, request.projectId) },
    request.automationDispatch?.executionContext,
  );
  if (
    providerType === 'ollama' ||
    (executionHarness !== 'claude' && executionHarness !== 'codex')
  )
    return;
  const paid = await paidAsChosen(request, executionHarness, model).catch(
    (error: unknown) => {
      if (error instanceof MessageRefusedBeforeSaveError) throw error;
      throw unread(BOT_CHAT_PAYER_UNREAD, error);
    },
  );
  if (!paid) throw new MessageRefusedBeforeSaveError(ORGANIZATION_CANNOT_PAY);
}

export async function assertAutomationMayUseBotChat(
  request: ChatSendMessageRequest,
  selection: BotTurnSelection,
): Promise<void> {
  const { automationDispatch } = request;
  if (!automationDispatch) return;
  const owner = parseWorkspaceContext(
    automationDispatch.executionContext ?? 'personal',
  );
  await assertSameOwner(request, owner);
  if (owner?.kind === 'organization')
    await assertOrganizationPays(request, selection);
}
