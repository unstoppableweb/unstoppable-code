import { readField } from '@/lib/slack/response';

const TEAM_NAME_MAX_LENGTH = 120;
// eslint-disable-next-line no-control-regex -- strips control characters from a display name
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;

export function cleanSlackTeamName(value: string | undefined): string {
  return (value ?? '')
    .replace(CONTROL_CHARACTERS, '')
    .trim()
    .slice(0, TEAM_NAME_MAX_LENGTH)
    .trim();
}

function cleanedTeamNameOrNull(value: unknown): string | null {
  const cleaned = cleanSlackTeamName(
    typeof value === 'string' ? value : undefined,
  );
  return cleaned.length > 0 ? cleaned : null;
}

export function readOauthTeamName(body: unknown): string | null {
  return cleanedTeamNameOrNull(readField(readField(body, 'team'), 'name'));
}

export function readAuthTestTeamName(
  body: unknown,
  teamId: string,
): string | null {
  if (readField(body, 'team_id') !== teamId) return null;
  return cleanedTeamNameOrNull(readField(body, 'team'));
}
