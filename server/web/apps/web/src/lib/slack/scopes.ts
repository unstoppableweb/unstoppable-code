export const SLACK_USERS_READ_SCOPE = 'users:read';

export const SLACK_CUSTOMIZE_SCOPE = 'chat:write.customize';

export const SLACK_MEMBERSHIP_SCOPES: readonly string[] = [
  'channels:read',
  'groups:read',
];

export function hasSlackMembershipScopes(scopes: readonly string[]): boolean {
  return SLACK_MEMBERSHIP_SCOPES.every((scope) => scopes.includes(scope));
}
