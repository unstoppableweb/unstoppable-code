/**
 * An agent's Slack tab (CAN-9847): `slack-interest:list-terms` lists the
 * Slack interest terms the Orchestrator or one custom Bot contributes to the
 * profile this computer shares, and `slack-interest:remove-term` puts one
 * listed term on the block list, so it never syncs again.
 *
 * - Reached by this computer's windows, and tunneled to paired desktops and
 *   web Remote Control (announced with `features.slackInterestTerms`); never
 *   to phones or hosted sessions, whose channel lists don't hold them.
 * - Requests are checked against the protocol's strict schemas here, as the
 *   host checks a browser's before forwarding it.
 * - Compatibility projections over Electron main's Slack interest sync and
 *   block list (`slack-interest/terms-tab.ts`); the sync module loads on the
 *   first call.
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
import { registerIpcHandler } from './register';

async function desktopTab(): Promise<SlackInterestTabDeps> {
  return (await import('../slack-interest/desktop-sync'))
    .DESKTOP_SLACK_INTEREST_TAB;
}

export function registerSlackInterestTermsHandlers(
  tab: () => Promise<SlackInterestTabDeps> = desktopTab,
): void {
  registerIpcHandler(
    IPC_CHANNELS.slackInterestListTerms,
    async (_event, request: unknown): Promise<SlackInterestTermsListReply> => {
      const { agent } = SlackInterestTermsListRequestSchema.parse(request);
      return listSlackInterestTabTerms(await tab(), agent);
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.slackInterestRemoveTerm,
    async (_event, request: unknown): Promise<SlackInterestTermRemoveReply> => {
      const { agent, text } =
        SlackInterestTermRemoveRequestSchema.parse(request);
      return removeSlackInterestTabTerm(await tab(), agent, text);
    },
  );
}
