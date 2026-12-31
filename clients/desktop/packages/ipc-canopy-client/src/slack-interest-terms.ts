/**
 * An agent's Slack interest terms over `slack-interest:list-terms` and
 * `slack-interest:remove-term` (CAN-9847), for the agent's Slack tab. The
 * requests carry only the agent and a listed term's text; replies are
 * validated against the protocol's schemas. Calls resolve and never reject.
 */
import type {
  SlackInterestTermRemoveOutcome,
  SlackInterestTermsClient,
  SlackInterestTermsRead,
} from '@canopy/app-core';
import { CHANNEL_UNAVAILABLE_CODE } from '@canopy/protocol/remote-control';
import { REMOTE_IPC_CHANNELS } from '@canopy/protocol/remote-control/channels';
import {
  SlackInterestTermRemoveReplySchema,
  SlackInterestTermsListReplySchema,
} from '@canopy/protocol/remote-control/slack-interest-terms';
import {
  REMOTE_IPC_UNAUTHORIZED_CODE,
  type ChannelClient,
} from './channel-client';
import { anyReply } from './decoders';

/** The channel was refused: by this controller's list or by the host. */
function isRefused(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error))
    return false;
  return (
    error.code === CHANNEL_UNAVAILABLE_CODE ||
    error.code === REMOTE_IPC_UNAUTHORIZED_CODE
  );
}

export function createChannelSlackInterestTermsClient(
  channels: ChannelClient,
  /** Whether the computer serves the terms, at call time. */
  supported: () => boolean,
): SlackInterestTermsClient {
  return {
    supports: (): boolean => supported(),
    async list(agent): Promise<SlackInterestTermsRead> {
      if (!supported()) return { kind: 'unsupported' };
      let reply: unknown;
      try {
        reply = await channels.invoke(
          REMOTE_IPC_CHANNELS.slackInterestListTerms,
          anyReply<unknown>(),
          { agent },
        );
      } catch (error) {
        return isRefused(error) ? { kind: 'unsupported' } : { kind: 'failed' };
      }
      const parsed = SlackInterestTermsListReplySchema.safeParse(reply);
      if (!parsed.success) return { kind: 'failed' };
      switch (parsed.data.state) {
        case 'terms':
          return { kind: 'terms', terms: parsed.data.terms };
        case 'off':
          return { kind: 'off', offered: parsed.data.offered === true };
        case 'unreadable':
          return { kind: 'unreadable' };
      }
    },
    async remove(agent, text): Promise<SlackInterestTermRemoveOutcome> {
      if (!supported()) return 'unsupported';
      let reply: unknown;
      try {
        reply = await channels.invoke(
          REMOTE_IPC_CHANNELS.slackInterestRemoveTerm,
          anyReply<unknown>(),
          { agent, text },
        );
      } catch (error) {
        return isRefused(error) ? 'unsupported' : 'failed';
      }
      const parsed = SlackInterestTermRemoveReplySchema.safeParse(reply);
      return parsed.success ? parsed.data.outcome : 'failed';
    },
  };
}
