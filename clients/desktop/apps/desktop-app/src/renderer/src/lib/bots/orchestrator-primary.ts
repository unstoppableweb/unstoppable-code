/**
 * Whether the Orchestrator page can show the Orchestrator's Primary chat
 * (BOTS-20 slice 2, owner decisions D15 and N1).
 *
 * Main names the default Bot's Primary in `(app-advisor, home)` while the
 * Bots experiment is on, and lists it as null while Bots is off. The page
 * lands there only when the Bot list names a Primary AND that chat is in the
 * scope. Anything else (Bots off, provisioning pending or failed, a read
 * failure) answers null, so the page opens the Orchestrator's existing chats
 * as before. The renderer never creates a Primary or any chat in that scope.
 */
import type { BotsSnapshot } from '@canopy/app-core';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
} from '@canopy/protocol/chat-targets';

/** The two reads that decide it; both stay in main. */
export interface OrchestratorPrimaryReads {
  /** The computer's visible Bots, as the Bot registry lists them. */
  readonly listBots: () => Promise<BotsSnapshot>;
  /** The chat tab IDs in one chat scope, without creating anything. */
  readonly readChatTabIds: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => Promise<readonly string[]>;
}

/** The Orchestrator's Primary chat ID when the page can show it, else null. */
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
    // Viewing fails soft: the page opens the existing chats, and the failed
    // read is recorded.
    reportClientAppError(error);
    return null;
  }
}

let installedReads: OrchestratorPrimaryReads | null = null;

/**
 * Installs the reads for this renderer. The Bot renderer installs them at
 * load; a renderer that never does keeps today's Orchestrator page.
 */
export function installOrchestratorPrimaryReads(
  reads: OrchestratorPrimaryReads | null,
): void {
  installedReads = reads;
}

/** {@link readOrchestratorPrimaryChatId} over the installed reads. */
export function readInstalledOrchestratorPrimaryChatId(): Promise<
  string | null
> {
  return installedReads === null
    ? Promise.resolve(null)
    : readOrchestratorPrimaryChatId(installedReads);
}
