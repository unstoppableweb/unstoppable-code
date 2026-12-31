import {
  BotBrowserProfileCreateRefusedError,
  type BotBrowserProfileHost,
  type BotNamedBrowserProfile,
} from '@canopy/core-runtime/node/bots/browser-profile-setting';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import { raiseBotOwnerRequest } from './bots-monitors-proposals';

const BOT_BROWSER_PROFILE_READ_DEADLINE_MS = 5_000;
const BOT_BROWSER_PROFILE_CREATE_DEADLINE_MS = 30_000;

export function createDaemonBotBrowserProfileHost(
  owner: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>,
  deadlines: { readMs: number; createMs: number } = {
    readMs: BOT_BROWSER_PROFILE_READ_DEADLINE_MS,
    createMs: BOT_BROWSER_PROFILE_CREATE_DEADLINE_MS,
  },
): BotBrowserProfileHost {
  return {
    async readNamed(profileId): Promise<BotNamedBrowserProfile | null> {
      const answer = await raiseBotOwnerRequest(
        owner,
        { action: 'owner.bots.browserProfile.read', profileId },
        deadlines.readMs,
      );
      if (answer.kind !== 'bots.browserProfile.read')
        throw new Error(
          'Unexpected owner response for owner.bots.browserProfile.read.',
        );
      return answer.profile;
    },
    async createNamed(
      operationId,
      displayName,
    ): Promise<BotNamedBrowserProfile> {
      const answer = await raiseBotOwnerRequest(
        owner,
        {
          action: 'owner.bots.browserProfile.create',
          operationId,
          displayName,
        },
        deadlines.createMs,
      );
      if (answer.kind !== 'bots.browserProfile.create')
        throw new Error(
          'Unexpected owner response for owner.bots.browserProfile.create.',
        );
      if (answer.refused !== null)
        throw new BotBrowserProfileCreateRefusedError(answer.refused);
      if (answer.profile === null)
        throw new Error(
          'owner.bots.browserProfile.create answered no profile and no refusal.',
        );
      return answer.profile;
    },
  };
}
