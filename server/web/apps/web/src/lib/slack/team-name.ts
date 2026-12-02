// A Slack workspace's display name, from Sign in with Slack's id_token
// (CAN-7606), from `oauth.v2.access` at install, or from `auth.test` for an
// install saved before names were (CAN-8455). Slack sends it; we clean it the
// same way wherever it lands.

import { readField } from '@/lib/slack/response';

/** The width of the `team_name` columns. */
const TEAM_NAME_MAX_LENGTH = 120;
// eslint-disable-next-line no-control-regex -- strips control characters from a display name
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;

/** A display team name: trimmed, control characters removed, at most 120. */
export function cleanSlackTeamName(value: string | undefined): string {
  return (value ?? '')
    .replace(CONTROL_CHARACTERS, '')
    .trim()
    .slice(0, TEAM_NAME_MAX_LENGTH)
    .trim();
}

/** A reported name, cleaned; `null` when it isn't a string or cleans to nothing. */
function cleanedTeamNameOrNull(value: unknown): string | null {
  const cleaned = cleanSlackTeamName(
    typeof value === 'string' ? value : undefined,
  );
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * `team.name` from an `oauth.v2.access` response, cleaned; `null` when the
 * response has none or it cleans to nothing.
 */
export function readOauthTeamName(body: unknown): string | null {
  return cleanedTeamNameOrNull(readField(readField(body, 'team'), 'name'));
}

/**
 * `team` from an `auth.test` response for the bot token of install
 * `teamId`, cleaned; `null` when the response names no team, or another one.
 */
export function readAuthTestTeamName(
  body: unknown,
  teamId: string,
): string | null {
  if (readField(body, 'team_id') !== teamId) return null;
  return cleanedTeamNameOrNull(readField(body, 'team'));
}
