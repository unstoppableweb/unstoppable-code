import { readField } from '@/lib/slack/response';

// ---------------------------------------------------------------------------
// Renewing a rotating Slack bot token (CAN-7603).
//
// A Slack app with token rotation issues bot tokens that expire about 12 hours
// after they are issued. `oauth.v2.access` with `grant_type=refresh_token`
// returns a new bot token and a new refresh token, and the old refresh token
// stops working. The "Add to Slack" install holds the row lock during the
// exchange so a refresh token is spent once.
// ---------------------------------------------------------------------------

const SLACK_OAUTH_ACCESS_URL = 'https://slack.com/api/oauth.v2.access';

/** Inside the install store’s refresh transaction timeout. */
const SLACK_TOKEN_REFRESH_TIMEOUT_MS = 10_000;

/** A token closer than this to its expiry is refreshed before use. */
export const SLACK_BOT_TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;

/** `oauth.v2.access` errors meaning the refresh token can never work again. */
const DEAD_REFRESH_TOKEN_ERRORS: ReadonlySet<string> = new Set([
  'account_inactive',
  'invalid_refresh_token',
  'token_revoked',
]);

/** Seconds until a rotating token expires, as Slack reports them. */
export function isTokenLifetime(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/** The Slack app a refresh is sent as. */
interface SlackAppClient {
  readonly clientId: string;
  readonly clientSecret: string;
}

export type SlackBotTokenRefreshFailure =
  | 'not_configured'
  | 'request_failed'
  | 'rejected'
  | 'malformed_response';

type SlackTokenRefreshResult =
  | {
      readonly kind: 'rotated';
      readonly botToken: string;
      readonly refreshToken: string;
      readonly expiresInSeconds: number;
    }
  /** Slack refused the refresh token for good: a new install or sign-in. */
  | { readonly kind: 'dead'; readonly slackError: string }
  | {
      readonly kind: 'failed';
      readonly code: SlackBotTokenRefreshFailure;
      readonly slackError?: string;
    };

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Exchanges a refresh token for the next bot token and refresh token. A
 * `null` client (the Slack app isn't configured) sends nothing.
 */
export async function requestSlackTokenRefresh(
  client: SlackAppClient | null,
  refreshToken: string,
): Promise<SlackTokenRefreshResult> {
  if (client === null) return { kind: 'failed', code: 'not_configured' };
  let body: unknown;
  let httpStatus: number;
  try {
    const response = await fetch(SLACK_OAUTH_ACCESS_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: client.clientId,
        client_secret: client.clientSecret,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
      signal: AbortSignal.timeout(SLACK_TOKEN_REFRESH_TIMEOUT_MS),
    });
    httpStatus = response.status;
    body = await response.json();
  } catch {
    return { kind: 'failed', code: 'request_failed' };
  }
  if (readField(body, 'ok') !== true) {
    const slackError = nonEmptyString(readField(body, 'error'));
    if (slackError !== undefined && DEAD_REFRESH_TOKEN_ERRORS.has(slackError)) {
      return { kind: 'dead', slackError };
    }
    return {
      kind: 'failed',
      code: 'rejected',
      slackError: slackError ?? `http_${httpStatus}`,
    };
  }
  const botToken = nonEmptyString(readField(body, 'access_token'));
  const nextRefreshToken = nonEmptyString(readField(body, 'refresh_token'));
  const expiresIn = readField(body, 'expires_in');
  if (
    readField(body, 'token_type') !== 'bot' ||
    botToken === undefined ||
    nextRefreshToken === undefined ||
    typeof expiresIn !== 'number' ||
    !isTokenLifetime(expiresIn)
  ) {
    return { kind: 'failed', code: 'malformed_response' };
  }
  return {
    kind: 'rotated',
    botToken,
    refreshToken: nextRefreshToken,
    expiresInSeconds: expiresIn,
  };
}
