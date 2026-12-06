// ---------------------------------------------------------------------------
// How Slack's keys read on the channel-neutral tables (CAN-9008). The one
// place that encodes them; the mirror SQL (`mirror-sql.ts`) spells the same
// mapping in SQL.
//
// - `channel` is `slack` on every row.
// - `realm` is the install workspace and the app: `<team id>:<app id>`. On a
//   message it is the team the event arrived through (`slack_events.team_id`);
//   on a link, the install team that authorized it.
// - On a message, `event_key` is Slack's event id, the address columns are
//   the channel, thread, message and sender ids, and `sender_realm` is the
//   sender's own team.
// - On a link, `external_user_id` is `<user team id>:<user id>`: a Slack user
//   is one person only within their own team. With the realm, the two
//   channel uniqueness rules (one active link per identity in a realm, one
//   per account in a realm) are each implied by Slack's own (one per app,
//   user team and user; one per account and install team), so a write Slack
//   accepts is never refused on the channel tables.
// - Event types use the channel vocabulary: `app_mention` is `mention` and a
//   thread `message` is `follow_up`; `direct_message` is the same.
//
// Slack ids never contain `:` (they are validated `[A-Z0-9]` ids), so the
// encoding is reversible.
// ---------------------------------------------------------------------------

import type { SlackEventKey } from '../event-store';

export const SLACK_CHANNEL = 'slack';

/** `<team id>:<app id>`. */
export function slackRealm(teamId: string, appId: string): string {
  return `${teamId}:${appId}`;
}

/** The team and app of a Slack realm, or null for anything else. */
export function slackRealmParts(
  realm: string,
): { readonly teamId: string; readonly appId: string } | null {
  const parts = realm.split(':');
  if (parts.length !== 2) return null;
  const [teamId, appId] = parts;
  if (!teamId || !appId) return null;
  return { teamId, appId };
}

/** `<user team id>:<user id>`, a link's `external_user_id`. */
export function slackLinkIdentity(userTeamId: string, slackUserId: string) {
  return `${userTeamId}:${slackUserId}`;
}

/** The user team and user of a link identity, or null for anything else. */
export function slackLinkIdentityParts(
  externalUserId: string,
): { readonly userTeamId: string; readonly slackUserId: string } | null {
  const parts = externalUserId.split(':');
  if (parts.length !== 2) return null;
  const [userTeamId, slackUserId] = parts;
  if (!userTeamId || !slackUserId) return null;
  return { userTeamId, slackUserId };
}

/** A Slack event's key on `channel_events` and `channel_dispatches`. */
export interface SlackChannelEventKey {
  readonly channel: typeof SLACK_CHANNEL;
  readonly realm: string;
  readonly eventKey: string;
}

export function slackChannelEventKey(key: SlackEventKey): SlackChannelEventKey {
  return {
    channel: SLACK_CHANNEL,
    realm: slackRealm(key.teamId, key.appId),
    eventKey: key.eventId,
  };
}

/** The Slack key of a `channel_events` row, or null when it isn't Slack's. */
export function slackEventKeyOf(row: {
  readonly channel: string;
  readonly realm: string;
  readonly eventKey: string;
}): SlackEventKey | null {
  if (row.channel !== SLACK_CHANNEL) return null;
  const realm = slackRealmParts(row.realm);
  if (realm === null) return null;
  return { teamId: realm.teamId, appId: realm.appId, eventId: row.eventKey };
}

/** Slack's stored `event_type` as the channel tables store it. */
export function channelEventTypeOfSlack(eventType: string): string {
  switch (eventType) {
    case 'app_mention':
      return 'mention';
    case 'message':
      return 'follow_up';
    default:
      return eventType;
  }
}

/** A channel `event_type` on a Slack row, back in Slack's vocabulary. */
export function slackEventTypeOfChannel(eventType: string): string {
  switch (eventType) {
    case 'mention':
      return 'app_mention';
    case 'follow_up':
      return 'message';
    default:
      return eventType;
  }
}

/** The attempt `flow` of a Sign in with Slack round trip. */
export const SLACK_OIDC_FLOW = 'oidc';
/** The attempt `flow` of a desktop Connect Slack intent. */
export const SLACK_CONNECT_INTENT_FLOW = 'connect_intent';
