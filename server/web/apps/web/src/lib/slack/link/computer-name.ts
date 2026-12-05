/**
 * The name a linked computer gets when neither presence nor pairing names it
 * (CAN-7607). A leaf re-export of the channel core's value, so the Slack copy
 * can read it without the resolver's database and flag imports.
 */
export { CHANNEL_UNNAMED_COMPUTER as SLACK_UNNAMED_COMPUTER } from '@/lib/messaging-channels/core/contract';
