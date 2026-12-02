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
import { getBotRegistryStore } from './registry-store';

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
  const store = getBotRegistryStore();
  const admission = captureLocalBotEffectAdmission(claim.botId);
  try {
    await admitBotEffect(
      admission.withBot(claim.botId, {
        chatId: claim.sourceChatId,
        revision: claim.revision,
      }),
      (assertCurrent) =>
        store.setPrimary(
          claim.botId,
          claim.revision,
          destinationChatId,
          assertCurrent,
        ),
    );
  } catch (error) {
    logMainProcessWarn(
      '[bots] Primary handoff left the destination an ordinary chat:',
      error,
    );
    return false;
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
