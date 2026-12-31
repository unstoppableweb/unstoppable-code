import {
  createRemoteJWKSet,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from 'jose';
import { isSlackId } from '@/lib/slack/bot-installs';
import { readField } from '@/lib/slack/response';
import { cleanSlackTeamName } from '@/lib/slack/team-name';
import { hashLinkSecret, linkSecretsEqual } from './tokens';

export const SLACK_OIDC_ISSUER = 'https://slack.com';
export const SLACK_OIDC_AUTHORIZE_URL =
  'https://slack.com/openid/connect/authorize';
export const SLACK_OIDC_TOKEN_URL =
  'https://slack.com/api/openid.connect.token';
export const SLACK_OIDC_JWKS_URL = 'https://slack.com/openid/connect/keys';
export const SLACK_ID_TOKEN_ALGORITHM = 'RS256';

const TOKEN_EXCHANGE_TIMEOUT_MS = 10_000;
const JWKS_FETCH_TIMEOUT_MS = 5_000;
const CLOCK_TOLERANCE_SECONDS = 5;

const CLAIM_TEAM_ID = 'https://slack.com/team_id';
const CLAIM_USER_ID = 'https://slack.com/user_id';
const CLAIM_TEAM_NAME = 'https://slack.com/team_name';
const CLAIM_ENTERPRISE_ID = 'https://slack.com/enterprise_id';

export interface SlackOidcIdentity {
  readonly teamId: string;
  readonly userId: string;
  readonly enterpriseId: string | null;
  readonly teamName: string;
}

export interface SlackOidcDeps {
  readonly fetch: typeof fetch;
  readonly jwks: JWTVerifyGetKey;
}

let processJwks: JWTVerifyGetKey | null = null;

export function defaultSlackOidcDeps(): SlackOidcDeps {
  processJwks ??= createRemoteJWKSet(new URL(SLACK_OIDC_JWKS_URL), {
    timeoutDuration: JWKS_FETCH_TIMEOUT_MS,
  });
  return { fetch: globalThis.fetch, jwks: processJwks };
}

export type SlackOidcFailure =
  | 'exchange_unreachable'
  | 'exchange_rejected'
  | 'id_token_missing'
  | 'id_token_invalid'
  | 'nonce_mismatch'
  | 'claims_invalid';

export type SlackCodeExchangeResult =
  | { readonly ok: true; readonly idToken: string }
  | {
      readonly ok: false;
      readonly reason: SlackOidcFailure;
      readonly detail?: string;
    };

const SAFE_DETAIL = /^[a-z0-9_]{1,64}$/;

export async function exchangeSlackOidcCode(
  input: {
    readonly code: string;
    readonly redirectUri: string;
    readonly clientId: string;
    readonly clientSecret: string;
  },
  deps: SlackOidcDeps,
): Promise<SlackCodeExchangeResult> {
  let body: unknown;
  let httpStatus: number;
  try {
    const response = await deps.fetch(SLACK_OIDC_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: input.clientId,
        client_secret: input.clientSecret,
        code: input.code,
        redirect_uri: input.redirectUri,
        grant_type: 'authorization_code',
      }),
      signal: AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS),
    });
    httpStatus = response.status;
    body = await response.json();
  } catch {
    return { ok: false, reason: 'exchange_unreachable' };
  }
  if (httpStatus !== 200 || readField(body, 'ok') !== true) {
    const slackError = readField(body, 'error');
    const detail =
      typeof slackError === 'string' && SAFE_DETAIL.test(slackError)
        ? slackError
        : `http_${httpStatus}`;
    return { ok: false, reason: 'exchange_rejected', detail };
  }
  const idToken = readField(body, 'id_token');
  if (typeof idToken !== 'string' || idToken.length === 0) {
    return { ok: false, reason: 'id_token_missing' };
  }
  return { ok: true, idToken };
}

export type SlackIdTokenResult =
  | { readonly ok: true; readonly identity: SlackOidcIdentity }
  | { readonly ok: false; readonly reason: SlackOidcFailure };

function stringClaim(payload: JWTPayload, claim: string): string | undefined {
  const value: unknown = payload[claim];
  return typeof value === 'string' ? value : undefined;
}

export async function verifySlackIdToken(
  idToken: string,
  expected: {
    readonly clientId: string;
    readonly nonceHash: string;
    readonly now: Date;
  },
  deps: SlackOidcDeps,
): Promise<SlackIdTokenResult> {
  let payload: JWTPayload;
  try {
    const verified = await jwtVerify(idToken, deps.jwks, {
      issuer: SLACK_OIDC_ISSUER,
      audience: expected.clientId,
      algorithms: [SLACK_ID_TOKEN_ALGORITHM],
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      currentDate: expected.now,
      requiredClaims: ['exp', 'nonce'],
    });
    payload = verified.payload;
  } catch {
    return { ok: false, reason: 'id_token_invalid' };
  }
  const nonce = stringClaim(payload, 'nonce');
  if (
    nonce === undefined ||
    !linkSecretsEqual(hashLinkSecret(nonce), expected.nonceHash)
  ) {
    return { ok: false, reason: 'nonce_mismatch' };
  }
  const teamId = stringClaim(payload, CLAIM_TEAM_ID);
  const userId = stringClaim(payload, CLAIM_USER_ID);
  const enterpriseClaim = stringClaim(payload, CLAIM_ENTERPRISE_ID);
  const enterpriseId =
    enterpriseClaim === undefined || enterpriseClaim === ''
      ? null
      : enterpriseClaim;
  if (
    teamId === undefined ||
    userId === undefined ||
    !isSlackId(teamId) ||
    !isSlackId(userId) ||
    (enterpriseId !== null && !isSlackId(enterpriseId))
  ) {
    return { ok: false, reason: 'claims_invalid' };
  }
  return {
    ok: true,
    identity: {
      teamId,
      userId,
      enterpriseId,
      teamName: cleanSlackTeamName(stringClaim(payload, CLAIM_TEAM_NAME)),
    },
  };
}

export function buildSlackOidcAuthorizeUrl(input: {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly nonce: string;
}): string {
  const url = new URL(SLACK_OIDC_AUTHORIZE_URL);
  url.searchParams.set('scope', 'openid');
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state', input.state);
  url.searchParams.set('nonce', input.nonce);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('client_id', input.clientId);
  return url.toString();
}
