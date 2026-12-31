import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  admitBotEffect,
  captureLocalBotEffectAdmission,
} from './bot-effect-admission';
import { readBotPrimary } from './primary-chat';
import { ensureBotPrimaryReady } from './primary-provisioning';
import { writeBotPrimary } from './primary-writer';
import { getBotRegistryStore } from './store-runtime';

export interface PrimaryHandoffClaim {
  readonly botId: BotId;
  readonly sourceChatId: string;
  readonly revision: number;
}

export function isPrimaryHandoffRequest(command: {
  readonly cloneMode?: 'continuation' | 'in-place';
  readonly destinationTab?: {
    readonly forkedFrom?: { readonly continuedFromProvider?: string };
  };
}): boolean {
  return (
    command.cloneMode === 'continuation' &&
    command.destinationTab?.forkedFrom?.continuedFromProvider !== undefined
  );
}

export function readPrimaryHandoffClaim(
  scope: { readonly projectId: string; readonly worktreeId: string },
  sourceChatId: string,
): PrimaryHandoffClaim | null {
  if (scope.worktreeId !== BOT_PRIMARY_SCOPE_ID) return null;
  const botId = botIdForProjectId(scope.projectId);
  if (botId === null || botId === APP_ADVISOR_BOT_ID) return null;
  const primary = readBotPrimary(botId);
  if (primary === null || primary.chatId !== sourceChatId) return null;
  return { botId, sourceChatId, revision: primary.revision };
}

export function isPrimaryHandoffClaimCurrent(
  claim: PrimaryHandoffClaim,
): boolean {
  const primary = readBotPrimary(claim.botId);
  return (
    primary !== null &&
    primary.chatId === claim.sourceChatId &&
    primary.revision === claim.revision
  );
}

const handoffsByBot = new Map<BotId, Promise<unknown>>();

export function runPrimaryHandoffExclusive<Result>(
  botId: BotId,
  operation: () => Promise<Result>,
): Promise<Result> {
  const previous = handoffsByBot.get(botId) ?? Promise.resolve();
  const run = previous.catch((): void => undefined).then(operation);
  const settled = run.then(
    (): void => undefined,
    (): void => undefined,
  );
  handoffsByBot.set(botId, settled);
  void settled.then((): void => {
    if (handoffsByBot.get(botId) === settled) handoffsByBot.delete(botId);
  });
  return run;
}

async function registryNamesHandoff(
  claim: PrimaryHandoffClaim,
  destinationChatId: string,
): Promise<boolean> {
  try {
    const store = getBotRegistryStore();
    await store.loadForRead();
    const record = store
      .snapshot()
      .find((candidate) => candidate.botId === claim.botId);
    return (
      record !== undefined &&
      record.deletedAt === null &&
      record.primaryChatId === destinationChatId &&
      record.primaryRevision === claim.revision + 1
    );
  } catch {
    return false;
  }
}

export async function promotePrimaryHandoff(
  claim: PrimaryHandoffClaim,
  destinationChatId: string,
): Promise<boolean> {
  const admission = captureLocalBotEffectAdmission(claim.botId);
  try {
    await admitBotEffect(
      admission.withBot(claim.botId, {
        chatId: claim.sourceChatId,
        revision: claim.revision,
      }),
      (assertCurrent) =>
        writeBotPrimary(
          claim.botId,
          claim.revision,
          destinationChatId,
          assertCurrent,
        ),
    );
  } catch (error) {
    if (!(await registryNamesHandoff(claim, destinationChatId))) {
      logMainProcessWarn(
        '[bots] Primary handoff left the destination an ordinary chat:',
        error,
      );
      return false;
    }
  }
  try {
    await ensureBotPrimaryReady(claim.botId, admission);
  } catch (error) {
    logMainProcessWarn(
      '[bots] Primary handoff role mirrors are waiting for repair:',
      error,
    );
  }
  return true;
}
