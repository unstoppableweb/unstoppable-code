// ---------------------------------------------------------------------------
// Sign in with Slack (OpenID Connect), CAN-7606.
//
// Only `openid` is requested: the verified id_token's team and user are all
// the link needs. The code is exchanged at `openid.connect.token` with the
// exact `redirect_uri` the attempt pinned; the access token in the response is
// discarded (never stored, never logged). The id_token is verified with jose
// against Slack's fixed JWKS URL, never one taken from a response:
// - `iss` is `https://slack.com`, `aud` is our client id, `exp` is checked
//   with a few seconds of clock tolerance at most;
// - the algorithm is pinned to RS256, the only value Slack's discovery
//   document (`https://slack.com/.well-known/openid-configuration`) lists in
//   `id_token_signing_alg_values_supported`. Revisit this constant if Slack
//   ever advertises another; jose refuses any other `alg` header;
// - `nonce` must hash to the attempt's stored nonce hash.
// The team, user, enterprise and team name come only from the verified token,
// and each id must pass the Slack id pattern.
// ---------------------------------------------------------------------------

import {
  createRemoteJWKSet,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from 'jose';
import { isSlackId } from '@/lib/slack/bot-installs';
import { readField } from '@/lib/slack/response';
import { hashLinkSecret, linkSecretsEqual } from './tokens';

export const SLACK_OIDC_ISSUER = 'https://slack.com';
export const SLACK_OIDC_AUTHORIZE_URL =
  'https://slack.com/openid/connect/authorize';
export const SLACK_OIDC_TOKEN_URL =
  'https://slack.com/api/openid.connect.token';
export const SLACK_OIDC_JWKS_URL = 'https://slack.com/openid/connect/keys';
/** Slack's only advertised id_token signing algorithm (see file header). */
export const SLACK_ID_TOKEN_ALGORITHM = 'RS256';

const TOKEN_EXCHANGE_TIMEOUT_MS = 10_000;
const JWKS_FETCH_TIMEOUT_MS = 5_000;
const CLOCK_TOLERANCE_SECONDS = 5;
const TEAM_NAME_MAX_LENGTH = 120;
// eslint-disable-next-line no-control-regex -- strips control characters from a display name
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;

const CLAIM_TEAM_ID = 'https://slack.com/team_id';
const CLAIM_USER_ID = 'https://slack.com/user_id';
const CLAIM_TEAM_NAME = 'https://slack.com/team_name';
const CLAIM_ENTERPRISE_ID = 'https://slack.com/enterprise_id';

/** The Slack identity a verified id_token proves. */
export interface SlackOidcIdentity {
  readonly teamId: string;
  readonly userId: string;
  readonly enterpriseId: string | null;
  readonly teamName: string;
}

/** What the OIDC steps reach out to; replaced only in tests. */
export interface SlackOidcDeps {
  readonly fetch: typeof fetch;
  readonly jwks: JWTVerifyGetKey;
}

let processJwks: JWTVerifyGetKey | null = null;

/** The real deps: global fetch and one JWKS cache per process. */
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
      /** Slack's own `error` code or `http_<status>`, safe to log. */
      readonly detail?: string;
    };

const SAFE_DETAIL = /^[a-z0-9_]{1,64}$/;

/**
 * Exchanges the authorization code. Only the id_token is returned; the
 * access token in the same response is dropped here.
 */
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

/** A display team name: trimmed, control characters removed, at most 120. */
export function cleanSlackTeamName(value: string | undefined): string {
  return (value ?? '')
    .replace(CONTROL_CHARACTERS, '')
    .trim()
    .slice(0, TEAM_NAME_MAX_LENGTH)
    .trim();
}

/** Verifies the id_token and reads the Slack identity from it alone. */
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

/** Slack's authorize URL for one attempt: `openid` only. */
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
