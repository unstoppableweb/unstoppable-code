// Which custom Bots the Bot renderer may write chat state for (BOTS-09).
//
// The Bot renderer hosts every Bot (owner decision D2). It owns the canonical
// chat writes of the default Bot always, and of a custom Bot only while that
// Bot is active in the registry and the Bots Labs experiment is on. Anything
// else (an unknown, archiving, archived or deleted Bot, or Bots off) is
// refused here before a command leaves the renderer; main refuses the same
// cases on its side.
import type { BotsSnapshot } from '@canopy/app-core';
import { projectIdForBotId } from '@canopy/protocol/chat-targets';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  ensureLabsExperimentsSubscription,
  isLabsExperimentEnabled,
  useLabsExperimentsStore,
} from '../labsExperimentsStore';

let admittedCustomBotProjectIds: ReadonlySet<string> = new Set();

/** Records the active custom Bots of a registry read; any other read admits none. */
export function applyBotWriteAdmission(snapshot: BotsSnapshot): void {
  admittedCustomBotProjectIds =
    snapshot.status === 'ready'
      ? new Set(
          snapshot.bots
            .filter(
              (bot) =>
                bot.kind === 'custom' &&
                bot.deletedAt === null &&
                bot.archive === undefined,
            )
            .map((bot) => projectIdForBotId(bot.botId)),
        )
      : new Set();
}

/** Whether the Bots Labs experiment is on in this renderer's Labs snapshot. */
export function botsExperimentOn(): boolean {
  ensureLabsExperimentsSubscription();
  return isLabsExperimentEnabled(
    useLabsExperimentsStore.getState().snapshot,
    BOTS_EXPERIMENT_ID,
  );
}

/** Whether `projectId` is an active custom Bot's project while Bots is on. */
export function isCustomBotWriteAdmitted(projectId: string): boolean {
  return botsExperimentOn() && admittedCustomBotProjectIds.has(projectId);
}
