import type { ChannelAmbientLimits } from './ports';

/**
 * The ambient reply limits (CAN-9801): per conversation (a Slack channel),
 * at most 6 ambient replies an hour across every agent and 3 per agent.
 * Over a limit the reply stays silent; nothing is queued. The reply worker
 * holds them under its reservation; the dispatch worker reads them so a
 * topic post asks no computer for a reply they would refuse (CAN-9803).
 */
export const CHANNEL_AMBIENT_LIMITS: ChannelAmbientLimits = {
  perConversation: 6,
  perOwner: 3,
  windowMs: 60 * 60_000,
};
