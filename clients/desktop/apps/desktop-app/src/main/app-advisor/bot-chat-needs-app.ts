import { readChatSecretPresence } from '@canopy/core-runtime/node/agent/secrets';
import { takesOwedHistory } from '@canopy/core-runtime/node/agent/tools-on-turns';
import { losesForkedMessages } from '@canopy/core-runtime/node/chat/owed-history';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { copilotHistoryNeedsApp } from '../canopy-runtime/copilot-owed-history';
import { daemonHidesCopilotSecrets } from '../canopy-runtime/copilot-saved-secrets';
import {
  readHostedTurnSettings,
  type HostedTurnSettings,
} from '../canopy-runtime/daemon-chat-hosted-turn-settings';
import { organizationTurnKeptBy } from '../canopy-runtime/organization-agent-turn';
import { copilotCreditsRefusal } from '../lib/copilot-credits-refusal';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { MessageRefusedBeforeSaveError } from '../lib/message-refusal';
import { getDataDir } from '../lib/paths';
import { readChatAuthorizationFacts } from '../services/chat-authorization-facts';
import type { BotTurnSelection } from './bot-turn-selection';

type BotChat = Pick<
  ChatSendMessageRequest,
  'projectId' | 'worktreeId' | 'chatId' | 'aiCreditsRouting'
>;
type Agent = Pick<BotTurnSelection, 'model' | 'executionHarness'>;

async function assertReady(
  session: BotChat,
  { model, executionHarness }: Agent,
): Promise<void> {
  if (executionHarness === 'cursor') {
    const { isCursorRuntimeAvailable } =
      await import('../cursor/runtime-availability');
    if (!(await isCursorRuntimeAvailable()))
      throw new Error(
        'Connect Cursor in Settings to send with Cursor, or choose another model.',
      );
  }
  if (executionHarness !== 'opencode') return;
  const { assertOpenCodeSelectionAvailable } =
    await import('../opencode/selection');
  await assertOpenCodeSelectionAvailable({ model, session });
}

async function copilotIsUnready({
  model,
  executionHarness,
}: Agent): Promise<boolean> {
  if (executionHarness !== 'copilot') return false;
  const [{ isCopilotRuntimeAvailable }, { assertCopilotModelAvailable }] =
    await Promise.all([
      import('../copilot/runtime-availability'),
      import('../copilot/connection'),
    ]);
  if (!(await isCopilotRuntimeAvailable())) return true;
  await assertCopilotModelAvailable(model);
  return false;
}

const runsOnOllama = ({ executionHarness }: Agent): boolean =>
  executionHarness === 'claude' || executionHarness === 'codex';

async function secretsNeedApp(
  chat: BotChat,
  agent: Agent,
  read: HostedTurnSettings,
): Promise<boolean> {
  const { projectId, worktreeId, chatId } = chat;
  const found = await readChatSecretPresence({
    dataRoot: getDataDir(),
    scope: { projectId, worktreeId, chatId },
  });
  const states = Object.values(found);
  if (states.some((state) => state !== 'absent' && state !== 'present'))
    return true;
  if (!states.includes('present')) return false;
  return (
    runsOnOllama(agent) ||
    (agent.executionHarness === 'copilot' &&
      !(await daemonHidesCopilotSecrets(chat, read)))
  );
}

async function bringsHistory(
  read: HostedTurnSettings,
  agent: Agent,
): Promise<boolean> {
  const onCopilot = agent.executionHarness === 'copilot';
  if (read.status !== 'read') return read.status === 'unread';
  const { providerSwitchSeedPending, forkedFrom } = read.stored;
  if (
    read.unreadable.includes('providerSwitchSeedPending') ||
    read.unreadable.includes('forkedFrom')
  )
    return true;
  if (runsOnOllama(agent)) return false;
  if (onCopilot) return copilotHistoryNeedsApp(read);
  if (providerSwitchSeedPending !== true)
    return losesForkedMessages(forkedFrom);
  const { cursorForkGetsHistoryTwice } =
    await import('../lib/stored-send-settings');
  return (
    read.bringsOwedHistory !== true ||
    !takesOwedHistory(agent.executionHarness) ||
    cursorForkGetsHistoryTwice(agent.executionHarness, read.stored)
  );
}

const runsCopilotTurn = (read: HostedTurnSettings): boolean =>
  read.status !== 'unread' && read.copilotTurn?.kind === 'available';

async function ownerNeedsApp(
  { projectId, worktreeId, chatId }: BotChat,
  { model }: Agent,
  read: HostedTurnSettings,
): Promise<boolean> {
  if (read.status !== 'read') return read.status === 'unread';
  if (read.personalTurn === false) return true;
  const recorded = await readChatAuthorizationFacts(
    projectId,
    worktreeId,
    chatId,
  );
  if (!recorded) return true;
  return (
    (await organizationTurnKeptBy(recorded.executionContext, model)) !==
    undefined
  );
}

export async function botChatNeedsApp(
  chat: BotChat,
  agent: Agent,
): Promise<boolean> {
  await assertReady(chat, agent);
  try {
    const onCopilot = agent.executionHarness === 'copilot';
    const read = await (onCopilot
      ? readHostedTurnSettings(chat, { checkCopilotTurn: true })
      : readHostedTurnSettings(chat));
    const credits =
      read.status === 'read'
        ? read.stored.aiCreditsRouting
        : chat.aiCreditsRouting;
    const refusal = copilotCreditsRefusal(agent.executionHarness, credits);
    if (refusal) throw refusal;
    if (
      onCopilot &&
      credits?.active === true &&
      (read.status === 'unread' || read.readsCreditsPeriod !== true)
    )
      return true;
    if (await bringsHistory(read, agent)) return true;
    if (onCopilot && !runsCopilotTurn(read)) return true;
    const needs = await Promise.all([
      copilotIsUnready(agent),
      secretsNeedApp(chat, agent, read),
      ownerNeedsApp(chat, agent, read),
    ]);
    return needs.includes(true);
  } catch (error) {
    if (error instanceof MessageRefusedBeforeSaveError) throw error;
    logMainProcessWarn("[chat] Couldn't check where a Bot's turn can run", {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return true;
  }
}
