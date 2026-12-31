import type { BotsSnapshot } from '@canopy/app-core';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
} from '@canopy/protocol/chat-targets';

export interface OrchestratorPrimaryReads {
  readonly listBots: () => Promise<BotsSnapshot>;
  readonly readChatTabIds: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => Promise<readonly string[]>;
}

export async function readOrchestratorPrimaryChatId(
  reads: OrchestratorPrimaryReads,
): Promise<string | null> {
  try {
    const snapshot = await reads.listBots();
    if (snapshot.status !== 'ready') return null;
    const chatId =
      snapshot.bots.find((bot) => bot.botId === APP_ADVISOR_BOT_ID)
        ?.primaryChatId ?? null;
    if (chatId === null) return null;
    const tabIds = await reads.readChatTabIds({
      projectId: APP_ADVISOR_PROJECT_ID,
      worktreeId: BOT_PRIMARY_SCOPE_ID,
    });
    return tabIds.includes(chatId) ? chatId : null;
  } catch (error) {
    reportClientAppError(error);
    return null;
  }
}

let installedReads: OrchestratorPrimaryReads | null = null;

export function installOrchestratorPrimaryReads(
  reads: OrchestratorPrimaryReads | null,
): void {
  installedReads = reads;
}

export async function readListedPrimaryChatId(
  projectId: string,
): Promise<string | null> {
  try {
    const snapshot = await installedReads?.listBots();
    if (snapshot?.status !== 'ready') return null;
    const botId = botIdForProjectId(projectId);
    return (
      snapshot.bots.find((bot) => bot.botId === botId)?.primaryChatId ?? null
    );
  } catch (error) {
    reportClientAppError(error);
    return null;
  }
}

export function readInstalledOrchestratorPrimaryChatId(): Promise<
  string | null
> {
  return installedReads === null
    ? Promise.resolve(null)
    : readOrchestratorPrimaryChatId(installedReads);
}
