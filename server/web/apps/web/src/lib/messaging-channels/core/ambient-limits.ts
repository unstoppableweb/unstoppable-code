import type { ChannelAmbientLimits } from './ports';

export const CHANNEL_AMBIENT_LIMITS: ChannelAmbientLimits = {
  perConversation: 6,
  perOwner: 3,
  windowMs: 60 * 60_000,
};
