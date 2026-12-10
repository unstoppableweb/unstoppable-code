import { BRAND } from '@canopy/brand/current';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import { readLedgerChatArchived } from '../ledger/session-end-sweep-ports';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getBotProposalsFilePath } from '../lib/paths';
import { readBotInstructions, saveBotInstructions } from './bot-home';
import { isBotsExperimentEnabled } from './gate';
import {
  createBotInstructionsChatChanges,
  type BotInstructionsChatChanges,
  type BotInstructionsIo,
} from './instructions-change';
import {
  createBotProposalNoticeDelivery,
  type BotProposalNoticeDelivery,
} from './proposal-notices';
import {
  createBotProposalStore,
  type BotProposalStore,
  type BotProposer,
} from './proposal-store';
import {
  createBotProposalService,
  newBotProposalId,
  type BotProposalService,
} from './proposals';
import { readVisibleBots } from './visibility';
import type { BotWakeCheckIo } from './wake-check';

let singleton: BotProposalService | null = null;
let instructionChangesSingleton: BotInstructionsChatChanges | null = null;

/** The settings editor's instructions I/O (CAN-7410), for chat changes. */
const BOT_INSTRUCTIONS_IO: BotInstructionsIo = {
  read: readBotInstructions,
  save: saveBotInstructions,
};
let storeSingleton: BotProposalStore | null = null;
let noticeSingleton: BotProposalNoticeDelivery | null = null;

/** One store per process: the service and notice delivery share its queue. */
function getBotProposalStore(): BotProposalStore {
  return (storeSingleton ??= createBotProposalStore({
    filePath: getBotProposalsFilePath(),
    now: (): Date => new Date(),
    isEnabled: isBotsExperimentEnabled,
    log: (message, error): void =>
      logMainProcessWarn(`[bots] ${message}`, error),
  }));
}

async function proposerProjects(
  proposer: BotProposer,
): Promise<{ projectId: string; displayName: string }[]> {
  // Deferred: project discovery imports the chat and sidebar services.
  const { listAuthorizedProjects } =
    await import('../project-discovery/owner-policy');
  const projects = await listAuthorizedProjects(
    proposer.kind === 'project_agent'
      ? {
          kind: 'project_agent',
          projectId: proposer.projectId,
          worktreeId: proposer.worktreeId,
          chatId: proposer.chatId,
        }
      : { kind: 'app_advisor', chatId: proposer.chatId },
  );
  return projects.filter((project) => !project.synthetic);
}

/** The projects a proposer's agent may discover, as bots.list shows pins. */
async function proposerProjectIds(
  proposer: BotProposer,
): Promise<ReadonlySet<string>> {
  return new Set(
    (await proposerProjects(proposer)).map((project) => project.projectId),
  );
}

/** Names for the card's pins: only projects the proposer may see (CAN-8133). */
export async function readBotProposalProjectNames(
  proposer: BotProposer,
): Promise<ReadonlyMap<string, string>> {
  return new Map(
    (await proposerProjects(proposer)).map((project) => [
      project.projectId,
      project.displayName,
    ]),
  );
}

/**
 * Main's routines for a Bot's wake check proposals (CAN-9816). Deferred:
 * the automations service imports much of main.
 */
const BOT_WAKE_CHECK_IO: BotWakeCheckIo = {
  read: async (automationId, botId) => {
    const { getAutomationsService } = await import('../automations/service');
    return getAutomationsService().readBotWakeCheckRoutine(automationId, botId);
  },
  write: async (change, admit) => {
    const { getAutomationsService } = await import('../automations/service');
    return getAutomationsService().writeBotWakeCheck(change, admit);
  },
};

/**
 * Main's Bot proposals. Accept and decline have no agent route; their one
 * caller is the trusted window route in `ipc/bot-proposals.ts` (CAN-8133).
 */
export function getBotProposalService(): BotProposalService {
  return (singleton ??= createBotProposalService({
    store: getBotProposalStore(),
    isEnabled: isBotsExperimentEnabled,
    newProposalId: newBotProposalId,
    readVisibleBots,
    proposerProjectIds,
    readChatArchived: (proposer) =>
      readLedgerChatArchived(
        { projectId: proposer.projectId, worktreeId: proposer.worktreeId },
        proposer.chatId,
      ),
    runtime: getDesktopCanopyRuntime,
    instructions: BOT_INSTRUCTIONS_IO,
    wakeChecks: BOT_WAKE_CHECK_IO,
  }));
}

/** Instructions changes the person asked for in a Bot's chat (CAN-8696). */
export function getBotInstructionsChatChanges(): BotInstructionsChatChanges {
  return (instructionChangesSingleton ??= createBotInstructionsChatChanges({
    io: BOT_INSTRUCTIONS_IO,
    isBotLive: async (botId) =>
      isBotsExperimentEnabled() &&
      (await readVisibleBots()).some((bot) => bot.botId === botId),
  }));
}

/** Tells proposing chats the person's answers, each once (CAN-8133). */
export function getBotProposalNoticeDelivery(): BotProposalNoticeDelivery {
  return (noticeSingleton ??= createBotProposalNoticeDelivery({
    store: getBotProposalStore(),
    deliver: async (message) => {
      const { deliverGeneratedWatcherMessageToChat } =
        await import('../services/watcher-chat-delivery');
      return deliverGeneratedWatcherMessageToChat(message);
    },
    brand: {
      displayName: BRAND.displayName,
      toolNamespace: BRAND.tools.namespace,
    },
    log: (message, error): void =>
      logMainProcessWarn(`[bots] ${message}`, error),
  }));
}
