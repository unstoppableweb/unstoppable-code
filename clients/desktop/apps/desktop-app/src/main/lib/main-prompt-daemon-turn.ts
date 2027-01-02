import { readChatSecretPresence } from '@canopy/core-runtime/node/agent/secrets';
import {
  gapsWithToolsOff,
  toolsOnUseReason,
} from '@canopy/core-runtime/node/agent/tools-on-turns';
import type { StoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import { CORE_CHAT_MESSAGE_SEND_OUTSIDE_EVENT_REVISION } from '@canopy/protocol/canopy-core';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import { isAgentModel, isOllamaModel } from '@canopy/desktop-shared/types';
import { agentRunsAs } from '../canopy-runtime/agent-chat-route';
import { toolsOnMainReason } from '../canopy-runtime/chat-send-route-facts';
import { keptByServiceLogins } from '../canopy-runtime/daemon-login-kind';
import {
  APP_SENDER_GAPS,
  isKnownStarter,
  startChoiceKeptBy,
  type AppSendMainReason,
} from './app-sender-gaps';
import { logMainProcessWarn } from './main-process-logging';
import { readWorkOwner } from './main-prompt-account';
import { getDataDir } from './paths';

interface MainPromptTurnChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly tab: PersistedChatTab;
  readonly botModeOrigins?: StoredBotModeOrigins;
}

type MainPromptStarter = 'hook' | 'person';

export type MainPromptMainReason =
  | AppSendMainReason
  | 'harness'
  | 'model'
  | 'account'
  | 'unread';

function storedReason({
  projectId,
  worktreeId,
  tab,
}: MainPromptTurnChat): MainPromptMainReason | undefined {
  const gap = APP_SENDER_GAPS.new_chat[0];
  if (gap) return gap;
  if (
    (tab.executionHarness !== 'claude' && tab.executionHarness !== 'codex') ||
    tab.providerType !== tab.executionHarness
  )
    return 'harness';
  if (!tab.model) return 'model';
  const choice = startChoiceKeptBy({
    thinkingLevel: tab.modelConfig?.thinkingLevel ?? tab.thinkingLevel,
    owesHistory: tab.providerSwitchSeedPending === true,
  });
  if (choice) return choice;
  const kept = toolsOnMainReason(
    {
      projectId,
      worktreeId,
      model: tab.model,
      interfaceMode: tab.interfaceMode,
      thinkingLevel: tab.modelConfig?.thinkingLevel ?? tab.thinkingLevel,
    },
    {
      agent: tab.executionHarness,
      planMode: tab.planMode === true,
      owesHistory:
        tab.providerSwitchSeedPending === true ||
        tab.staleSessionDetected !== undefined,
      unread: false,
    },
    tab.deferredToolsAllowed === false ? gapsWithToolsOff() : undefined,
  );
  if (kept) return kept;
  if (tab.executionContext !== undefined && tab.executionContext !== 'personal')
    return 'account';
  return undefined;
}

async function checksSavedSecrets(
  { projectId, worktreeId, tab }: MainPromptTurnChat,
  agent: 'claude' | 'codex',
): Promise<boolean> {
  try {
    const { daemonTakesTurnWithSecrets } =
      await import('../agent-secrets/daemon-turn-secrets');
    return await daemonTakesTurnWithSecrets(
      { projectId, worktreeId, chatId: tab.id },
      {
        agent,
        executionContext: tab.executionContext,
        savedMode: tab.approvalMode,
      },
    );
  } catch (error) {
    logMainProcessWarn(
      `[main-prompt-chat] Couldn't confirm that core-daemon can run chat ${tab.id} with its saved secrets.`,
      error,
    );
    return false;
  }
}

async function resolvedReason(
  chat: MainPromptTurnChat,
  provider: 'claude' | 'codex',
  model: string,
): Promise<MainPromptMainReason | undefined> {
  const { projectId, worktreeId, tab } = chat;
  if (isAgentModel(model)) {
    const runs = await agentRunsAs(model, provider, projectId);
    if (typeof runs === 'string') return 'model';
  }
  const [{ unservedTurnBilling }, { variablesNeedApp }] = await Promise.all([
    import('../canopy-runtime/electron-daemon-owner'),
    import('../canopy-runtime/settings-agent-variables'),
  ]);
  const scope = { projectId, worktreeId, chatId: tab.id };
  const [owner, billing, presence, settingsVariables] = await Promise.all([
    readWorkOwner(chat),
    unservedTurnBilling(
      provider,
      {
        ...scope,
        aiCreditsRouting: tab.aiCreditsRouting,
        subscriptionBillingOverride: tab.subscriptionBillingOverride,
      },
      model,
    ),
    readChatSecretPresence({ dataRoot: getDataDir(), scope }),
    variablesNeedApp(projectId, provider, {
      ownKeyIsLent: !isOllamaModel(model),
    }),
  ]);
  if (
    tab.executionContext === undefined
      ? owner !== undefined
      : owner?.kind !== 'personal'
  )
    return 'account';
  const found = Object.values(presence);
  const secrets = found.includes('unknown')
    ? 'unknown'
    : found.includes('present')
      ? 'present'
      : 'absent';
  return toolsOnUseReason(provider, {
    paidInApp: billing !== undefined,
    secrets,
    checksSecrets:
      secrets !== 'present' || (await checksSavedSecrets(chat, provider)),
    settingsVariables,
  });
}

export function mainPromptMainReason(
  chat: MainPromptTurnChat,
  starter: MainPromptStarter,
): Promise<MainPromptMainReason | undefined> {
  return keptByServiceLogins(() => chatMainReason(chat, starter));
}

async function chatMainReason(
  chat: MainPromptTurnChat,
  starter: MainPromptStarter,
): Promise<MainPromptMainReason | undefined> {
  const outside = starter === 'hook' && !isKnownStarter('new_chat', chat);
  if (outside && chat.botModeOrigins !== undefined) return 'starter_unknown';
  const stored = storedReason(chat);
  if (stored) return stored;
  const { executionHarness, model } = chat.tab;
  if (!model || (executionHarness !== 'claude' && executionHarness !== 'codex'))
    return 'harness';
  try {
    if (outside) {
      const { daemonSendsOlderThan } =
        await import('../canopy-runtime/settings-agent-variables');
      if (
        await daemonSendsOlderThan(
          CORE_CHAT_MESSAGE_SEND_OUTSIDE_EVENT_REVISION,
        )
      )
        return 'starter_unknown';
    }
    return await resolvedReason(chat, executionHarness, model);
  } catch (error) {
    logMainProcessWarn(
      `[main-prompt-chat] Chat ${chat.tab.id} runs in the app, because what its turn needs could not be checked.`,
      error,
    );
    return 'unread';
  }
}
