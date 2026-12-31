import type { SlackEventKey } from '../event-store';

export const SLACK_CHANNEL = 'slack';

export function slackRealm(teamId: string, appId: string): string {
  return `${teamId}:${appId}`;
}

export function slackRealmParts(
  realm: string,
): { readonly teamId: string; readonly appId: string } | null {
  const parts = realm.split(':');
  if (parts.length !== 2) return null;
  const [teamId, appId] = parts;
  if (!teamId || !appId) return null;
  return { teamId, appId };
}

export function slackLinkIdentity(userTeamId: string, slackUserId: string) {
  return `${userTeamId}:${slackUserId}`;
}

export function slackLinkIdentityParts(
  externalUserId: string,
): { readonly userTeamId: string; readonly slackUserId: string } | null {
  const parts = externalUserId.split(':');
  if (parts.length !== 2) return null;
  const [userTeamId, slackUserId] = parts;
  if (!userTeamId || !slackUserId) return null;
  return { userTeamId, slackUserId };
}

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

export const SLACK_OIDC_FLOW = 'oidc';
export const SLACK_CONNECT_INTENT_FLOW = 'connect_intent';
