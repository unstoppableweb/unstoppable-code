/**
 * An agent's Slack tab (CAN-9847, CAN-9910): `slack-interest:list-terms` lists
 * the Slack interest terms the Orchestrator or one custom Bot contributes to
 * the profile this computer shares, and `slack-interest:remove-term` puts one
 * listed term on the block list, so it never syncs again.
 *
 * - Reached by this computer's windows, and tunneled to paired desktops and
 *   web Remote Control (announced with `features.slackInterestTerms`); never
 *   to phones or hosted sessions, whose channel lists don't hold them.
 * - Requests are checked against the protocol's strict schemas here, as the
 *   host checks a browser's before forwarding it.
 * - Served by core-daemon (`core.slack.interestTerms.list` and `.remove`) over
 *   `slack-interest/terms-route.ts` with no in-process fallback.
 */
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
} from '../slack-interest/terms-tab';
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
