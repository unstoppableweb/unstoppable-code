// ---------------------------------------------------------------------------
// Slack bot scopes the web checks against an install's stored scopes.
// ---------------------------------------------------------------------------

/**
 * The scope `users.info` needs. Installs from before CAN-7749 lack it until
 * they reinstall.
 */
export const SLACK_USERS_READ_SCOPE = 'users:read';

/**
 * The scopes a channel's member list needs (`conversations.members`, and
 * the membership events): public and private channels (CAN-9802). An
 * install without both never answers a post that tags someone, until it
 * reinstalls.
 */
export const SLACK_MEMBERSHIP_SCOPES: readonly string[] = [
  'channels:read',
  'groups:read',
];

/** Whether an install's granted scopes cover the channel member lists. */
export function hasSlackMembershipScopes(scopes: readonly string[]): boolean {
  return SLACK_MEMBERSHIP_SCOPES.every((scope) => scopes.includes(scope));
}
