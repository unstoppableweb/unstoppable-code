import type { BotsClient, BotsSnapshot } from '@canopy/app-core';
import { projectIdForBotId } from '@canopy/protocol/chat-targets';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  ensureLabsExperimentsSubscription,
  isLabsExperimentEnabled,
  useLabsExperimentsStore,
  whenLabsExperimentsHydrated,
} from '../labsExperimentsStore';

let admittedCustomBotProjectIds: ReadonlySet<string> = new Set();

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

export function botsExperimentOn(): boolean {
  ensureLabsExperimentsSubscription();
  return isLabsExperimentEnabled(
    useLabsExperimentsStore.getState().snapshot,
    BOTS_EXPERIMENT_ID,
  );
}

export function isCustomBotWriteAdmitted(projectId: string): boolean {
  return botsExperimentOn() && admittedCustomBotProjectIds.has(projectId);
}

export async function admitSelectedCustomBot(
  projectId: string,
  bots: Pick<BotsClient, 'list'> | undefined,
): Promise<boolean> {
  await whenLabsExperimentsHydrated();
  if (bots !== undefined) applyBotWriteAdmission(await bots.list());
  return isCustomBotWriteAdmitted(projectId);
}
