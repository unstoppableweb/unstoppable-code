import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  SlackInterestTermRemoveRequestSchema,
  SlackInterestTermsListRequestSchema,
  type SlackInterestTermRemoveReply,
  type SlackInterestTermsListReply,
} from '@canopy/protocol/remote-control/slack-interest-terms';
import {
  listSlackInterestTabTerms,
  removeSlackInterestTabTerm,
  type SlackInterestTabDeps,
} from '@canopy/core-runtime/node/slack-interest/terms-tab';
import {
  listSlackInterestTermsOnDaemon,
  removeSlackInterestTermOnDaemon,
} from '../slack-interest/terms-route';
import { registerIpcHandler } from './register';

export function registerSlackInterestTermsHandlers(
  tab?: () => Promise<SlackInterestTabDeps>,
): void {
  registerIpcHandler(
    IPC_CHANNELS.slackInterestListTerms,
    async (_event, request: unknown): Promise<SlackInterestTermsListReply> => {
      const { agent } = SlackInterestTermsListRequestSchema.parse(request);
      if (tab !== undefined) {
        return listSlackInterestTabTerms(await tab(), agent);
      }
      return listSlackInterestTermsOnDaemon(agent);
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.slackInterestRemoveTerm,
    async (_event, request: unknown): Promise<SlackInterestTermRemoveReply> => {
      const { agent, text } =
        SlackInterestTermRemoveRequestSchema.parse(request);
      if (tab !== undefined) {
        return removeSlackInterestTabTerm(await tab(), agent, text);
      }
      return removeSlackInterestTermOnDaemon(agent, text);
    },
  );
}
