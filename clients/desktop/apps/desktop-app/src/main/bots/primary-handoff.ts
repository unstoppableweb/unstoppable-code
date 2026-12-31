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

/**
 * Primary handoff (BOTS-24, 07-primary-chat.md › Handoff): continuing a Bot's
 * Primary chat on another harness creates the destination with the existing
 * continuation fork, and then the destination becomes the Primary in one
 * registry write that moves `primaryChatId` and increments
 * `primaryRevision`. The source stays an ordinary chat in the Bot's `home`
 * scope. Every other fork of the Primary stays refused.
 */
export interface PrimaryHandoffClaim {
  readonly botId: BotId;
  readonly sourceChatId: string;
  /** The `primaryRevision` the handoff read; the registry write is fenced by it. */
  readonly revision: number;
}

/**
 * The fork shape the cross-harness continue flow sends: a continuation whose
 * destination records the harness it was continued from. Split agents and
 * plain forks never carry `continuedFromProvider`, so they stay forks.
 */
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

/**
 * The claim when `sourceChatId` in `scope` is the current Primary of a
 * visible custom Bot (Bots experiment on), or `null`. While the experiment
 * is off no claim exists, so the fork protection still refuses. The
 * Orchestrator's Primary has no handoff yet (BOTS-20 slice 3 addresses it
 * without one), so its fork protection refuses too.
 */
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

/** Whether `claim` still names the Bot's current Primary at its revision. */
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

/** Runs one Bot's handoffs one at a time, in call order. */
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

/** Whether the registry names `destinationChatId` as this claim's next Primary. */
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

/**
 * Makes `destinationChatId` the Bot's Primary: one registry write, fenced by
 * the claim's revision and admitted only while the claim still holds, then
 * the role mirrors follow the registry through the Primary repair (the
 * destination gains `role: 'primary'`, the source loses it). Returns whether
 * the destination is the Primary afterwards. A claim that went stale (the
 * Bot was deleted, the experiment turned off, or another write moved the
 * Primary) leaves the destination an ordinary chat.
 */
export async function promotePrimaryHandoff(
  claim: PrimaryHandoffClaim,
  destinationChatId: string,
): Promise<boolean> {
  const admission = captureLocalBotEffectAdmission(claim.botId);
  try {
    // CAN-9910: through core-daemon, the Bot registry's one writer.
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
    // A connection lost after the send can hide a write the daemon did
    // commit: the registry, read again, is the answer.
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
    // The registry already names the destination; the next Primary repair
    // moves the role mirrors, and both chats stay protected meanwhile.
    logMainProcessWarn(
      '[bots] Primary handoff role mirrors are waiting for repair:',
      error,
    );
  }
  return true;
}
