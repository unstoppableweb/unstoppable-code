// ---------------------------------------------------------------------------
// "Add to Slack" install flow for the public `/slack` lander.
//
// One Slack app serves every environment. The shareable authorize URL comes
// from `SLACK_APP_INSTALL_URL`; the start route pins its `redirect_uri` to
// this deployment's `/api/slack/callback`, so staging and production each get
// their own round trip. Slack accepts any `redirect_uri` that matches or sits
// beneath a Redirect URL registered on the app, so every public callback URL
// must be registered there.
//
// The callback URL follows the backend API base: `<page origin>/api/slack/callback`
// by default, or `<BACKEND_API_URL_PREFIX>/slack/callback` when the split
// deployment is enabled. The start route (`/api/slack/install`, or
// `<prefix>/slack/install`) always runs on the callback's host, because its
// nonce cookie is host-only.
//
// CSRF (CAN-7689): the start mints a nonce, sets it in a host-only cookie
// scoped to the callback path, and signs `state` (`install-state.ts`) with the
// page origin, the exact callback URL and the start time. The callback
// exchanges the code only when `state` verifies, names this callback, is
// fresh, and matches the browser's nonce; any refusal exchanges and writes
// nothing. A callback with no `state` at all is an install started inside
// Slack: it goes back through the start route once to approve with our state.
// Every callback response clears the cookie.
//
// The callback exchanges the code with `oauth.v2.access`, which is what
// completes the install. The bot token it returns is kept with its refresh
// token and expiry (the app rotates tokens), envelope-encrypted and keyed by
// Slack team and app (`bot-installs.ts`, CAN-7603); everything that posts as
// the bot gets the token through `getSlackBotToken` (`bot-token.ts`). The user
// token is deliberately discarded: each user's own client signs in
// separately. Never revoke either — revoking an app's last token uninstalls
// the app.
//
// Forwarded workspaces (CAN-7905): a team in `SLACK_EVENTS_FORWARD_TEAM_IDS`
// uses staging's install, and production forwards its events there. Its
// callback still exchanges the code (the team is known only after
// `oauth.v2.access`), then stores nothing and answers `forwarded`. The tokens
// are discarded, never revoked, and no Slack call follows the exchange.
//
// Config absent → feature off: without both env values the page 404s.
// ---------------------------------------------------------------------------

import {
  LOCAL_BACKEND_API_BASE,
  resolveBackendApiBase,
} from '@/lib/backend-api/config';
import type { GitHubCloudInstallRouting } from '@/lib/github/cloud-install-state';
import { loggerFor } from '@/lib/logger';
import { resolveTrustedOrigin } from '@/lib/request-origin';
import {
  PRISMA_SLACK_BOT_INSTALL_STORE,
  saveSlackBotInstall,
  type SlackBotInstallInput,
  type SlackBotInstallStore,
} from '@/lib/slack/bot-installs';
import {
  readSlackForwardedTeamIds,
  readSlackInstallConfig,
} from '@/lib/slack/config';
import {
  SLACK_INSTALL_STATE_COOKIE,
  SLACK_INSTALL_STATE_TTL_SECONDS,
  createSlackInstallState,
  inspectSlackInstallState,
  matchesSlackInstallNonce,
} from '@/lib/slack/install-state';
import {
  serializeSlackLinkStateCookie,
  type SlackLinkStateCookie,
} from '@/lib/slack/link/start';
import { isLinkSecretShape } from '@/lib/slack/link/tokens';
import { errorLogFields, readField } from '@/lib/slack/response';
import { readOauthTeamName } from '@/lib/slack/team-name';

const log = loggerFor('slack/app-install');

const SLACK_OAUTH_ACCESS_URL = 'https://slack.com/api/oauth.v2.access';

export const SLACK_INSTALL_PAGE_PATH = '/slack';
/**
 * The next step after installing: link your own Slack account to your
 * account and computer (CAN-7606), through sign-in when needed.
 */
export const SLACK_CONNECT_PAGE_PATH = '/slack/connect';
/** Paths after the backend API base, which is `/api` unless split deployment is on. */
const SLACK_INSTALL_CALLBACK_API_PATH = '/slack/callback';
const SLACK_INSTALL_START_API_PATH = '/slack/install';
/** The callback route as mounted inside the pod and on same-origin hosts. */
export const SLACK_INSTALL_CALLBACK_SAME_ORIGIN_PATH = `${LOCAL_BACKEND_API_BASE}${SLACK_INSTALL_CALLBACK_API_PATH}`;
/** The callback route after the backend API base. */
export const SLACK_INSTALL_CALLBACK_ROUTE_SUFFIX =
  SLACK_INSTALL_CALLBACK_API_PATH;
/** The split deployment's start link names the page origin in this query parameter. */
export const SLACK_INSTALL_FROM_PARAM = 'from';

const EXCHANGE_TIMEOUT_MS = 10_000;

export type SlackInstallStatus =
  | 'installed'
  | 'cancelled'
  | 'failed'
  | 'expired'
  // The workspace is in the forward list and uses staging's install (CAN-7905).
  | 'forwarded';

/** Headers on every start and callback redirect. */
const REDIRECT_HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'X-Robots-Tag': 'noindex',
} as const;

/**
 * The public callback URL. `origin` is the host that served the request; it
 * only applies when the API base is the same-origin `/api`.
 */
export function slackInstallCallbackUrl(origin: URL): string {
  return new URL(
    `${resolveBackendApiBase()}${SLACK_INSTALL_CALLBACK_API_PATH}`,
    origin,
  ).toString();
}

/**
 * The start route the Add to Slack link targets. It sits on the callback's
 * host in every deployment mode, so the nonce cookie it sets reaches the
 * callback. In a split deployment a top-level link sends no `Origin`, so the
 * page origin rides along as `?from=`, which the start checks against the
 * allowed client origins.
 */
export function slackInstallStartUrl(
  origin: URL,
  frontendOrigin?: string,
): string {
  const base = resolveBackendApiBase();
  const url = new URL(`${base}${SLACK_INSTALL_START_API_PATH}`, origin);
  if (base !== LOCAL_BACKEND_API_BASE && frontendOrigin !== undefined) {
    url.searchParams.set(SLACK_INSTALL_FROM_PARAM, frontendOrigin);
  }
  return url.toString();
}

/** `/slack?status=<status>` on `origin`. */
export function slackInstallPageUrl(
  origin: string,
  status: SlackInstallStatus,
): string {
  const url = new URL(SLACK_INSTALL_PAGE_PATH, origin);
  url.searchParams.set('status', status);
  return url.toString();
}

export interface SlackInstallStart {
  readonly authorizeUrl: string;
  readonly cookie: SlackLinkStateCookie;
}

/**
 * Starts one install attempt for the server's routing decision: the authorize
 * URL with this deployment's `redirect_uri` and a signed `state`, and the
 * nonce cookie. Every other configured parameter, `user_scope` included,
 * passes through untouched. `null` when the feature is not configured or no
 * signing secret is. Writes nothing.
 */
export function startSlackInstall(input: {
  readonly routing: GitHubCloudInstallRouting;
  readonly now?: Date;
}): SlackInstallStart | null {
  const config = readSlackInstallConfig();
  if (!config) return null;
  const redirectUri = new URL(
    input.routing.completionPath,
    input.routing.completionOrigin,
  ).toString();
  const minted = createSlackInstallState(
    { frontendOrigin: input.routing.frontendOrigin, redirectUri },
    input.now ?? new Date(),
  );
  if (!minted) return null;
  const authorizeUrl = new URL(config.authorizeUrl);
  authorizeUrl.searchParams.set('redirect_uri', redirectUri);
  authorizeUrl.searchParams.set('state', minted.state);
  const redirect = new URL(redirectUri);
  return {
    authorizeUrl: authorizeUrl.toString(),
    cookie: {
      name: SLACK_INSTALL_STATE_COOKIE,
      value: minted.nonce,
      path: redirect.pathname,
      maxAgeSeconds: SLACK_INSTALL_STATE_TTL_SECONDS,
      secure: redirect.protocol === 'https:',
    },
  };
}

/**
 * The start route's 303: to Slack with the nonce cookie, or, when the start
 * is unavailable, to `failedLocation` with no cookie.
 */
export function slackInstallStartResponse(
  start: SlackInstallStart | null,
  failedLocation: string,
): Response {
  const headers = new Headers(REDIRECT_HEADERS);
  if (start === null) {
    headers.set('Location', failedLocation);
  } else {
    headers.set('Location', start.authorizeUrl);
    headers.append('set-cookie', serializeSlackLinkStateCookie(start.cookie));
  }
  return new Response(null, { status: 303, headers });
}

type SlackInstallResponse =
  | { readonly kind: 'bot'; readonly install: SlackBotInstallInput }
  | {
      readonly kind: 'unstorable';
      readonly reason: 'no_bot_token' | 'no_team';
      readonly teamId?: string;
    };

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** `expires_in` seconds: absent → `null`; anything but a number → `NaN`. */
function readExpiresIn(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  return typeof value === 'number' ? value : Number.NaN;
}

/** Comma-separated scopes → a clean list; anything else → none. */
function parseScopes(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  return value
    .split(',')
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0);
}

/** Classifies an `ok: true` exchange response. Total over any JSON value. */
function classifyInstallResponse(body: unknown): SlackInstallResponse {
  const botToken =
    readField(body, 'token_type') === 'bot'
      ? nonEmptyString(readField(body, 'access_token'))
      : undefined;
  const teamId = nonEmptyString(readField(readField(body, 'team'), 'id'));
  if (botToken === undefined) {
    return teamId === undefined
      ? { kind: 'unstorable', reason: 'no_bot_token' }
      : { kind: 'unstorable', reason: 'no_bot_token', teamId };
  }
  if (teamId === undefined) return { kind: 'unstorable', reason: 'no_team' };
  return {
    kind: 'bot',
    install: {
      teamId,
      teamName: readOauthTeamName(body),
      // Missing ids pass on as empty, which the save rejects as `failed`.
      appId: nonEmptyString(readField(body, 'app_id')) ?? '',
      botUserId: nonEmptyString(readField(body, 'bot_user_id')) ?? '',
      botToken,
      refreshToken: nonEmptyString(readField(body, 'refresh_token')) ?? null,
      // A malformed expiry passes on as-is, which the save rejects as `failed`.
      expiresInSeconds: readExpiresIn(readField(body, 'expires_in')),
      scopes: parseScopes(readField(body, 'scope')),
    },
  };
}

/** Logs and saves the bot install the exchange returned, when there is one. */
async function storeInstallResponse(
  body: unknown,
  store: SlackBotInstallStore,
): Promise<SlackInstallStatus> {
  const response = classifyInstallResponse(body);
  const responseTeamId =
    response.kind === 'bot' ? response.install.teamId : response.teamId;
  if (
    responseTeamId !== undefined &&
    readSlackForwardedTeamIds().has(responseTeamId)
  ) {
    // Store nothing and never revoke: revoking the last token uninstalls the
    // app, which staging's install shares.
    log.warn('Slack install refused', {
      teamId: responseTeamId,
      reason: 'forwarded_workspace',
    });
    return 'forwarded';
  }
  if (response.kind === 'unstorable') {
    log.warn('Slack install returned no storable bot token', {
      reason: response.reason,
      ...(response.teamId === undefined ? {} : { teamId: response.teamId }),
    });
    return 'installed';
  }
  const { teamId, appId } = response.install;
  const ids = { teamId, ...(appId ? { appId } : {}) };
  try {
    await saveSlackBotInstall(store, response.install);
  } catch (saveError: unknown) {
    log.error('Slack bot install could not be saved', {
      ...ids,
      ...errorLogFields(saveError),
    });
    return 'failed';
  }
  log.info('Slack bot install saved', ids);
  return 'installed';
}

export type SlackInstallCallbackResult =
  | {
      readonly kind: 'done';
      readonly status: SlackInstallStatus;
      /** The verified attempt's page origin when still trusted, else `null`. */
      readonly frontendOrigin: string | null;
    }
  /** An install started inside Slack: approve once more through our start. */
  | { readonly kind: 'restart' };

export interface SlackInstallCallbackInput {
  readonly params: URLSearchParams;
  /** The install nonce cookie's value, or `null`. */
  readonly stateCookie: string | null;
  /** This host's own callback URL, `slackInstallCallbackUrl(origin)`. */
  readonly callbackUrl: string;
  readonly now?: Date;
}

type SlackInstallRefusal =
  | 'state_unverified'
  | 'redirect_mismatch'
  | 'state_expired'
  | 'state_future'
  | 'nonce_mismatch'
  | 'stateless_loop'
  | 'stateless_no_code';

function refuse(
  reason: SlackInstallRefusal,
  status: SlackInstallStatus,
  frontendOrigin: string | null,
): SlackInstallCallbackResult {
  log.warn('Slack install callback refused', { reason });
  return { kind: 'done', status, frontendOrigin };
}

function errorStatus(error: string): SlackInstallStatus {
  return error === 'access_denied' ? 'cancelled' : 'failed';
}

function sameUrl(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}

/**
 * A callback with no `state` (or an empty one): an install started inside
 * Slack (the Shareable URL, a Marketplace listing, "Add apps"). Never
 * exchanges the code.
 */
function completeStatelessInstall(
  input: SlackInstallCallbackInput,
): SlackInstallCallbackResult {
  const error = input.params.get('error');
  if (error) {
    return { kind: 'done', status: errorStatus(error), frontendOrigin: null };
  }
  if (!input.params.get('code')) {
    return refuse('stateless_no_code', 'failed', null);
  }
  // We already sent this browser to Slack with our state, and it came back
  // without one: stop rather than loop.
  if (isLinkSecretShape(input.stateCookie)) {
    return refuse('stateless_loop', 'failed', null);
  }
  log.info('Slack install callback restarting', {
    reason: 'stateless_restart',
  });
  return { kind: 'restart' };
}

/**
 * Completes an install from Slack's redirect parameters and stores the
 * workspace's bot install, once the signed `state`, its callback URL, its
 * freshness and the browser's nonce cookie all check out. Any refusal
 * exchanges and stores nothing. `store` is replaced only in tests.
 */
export async function completeSlackInstall(
  input: SlackInstallCallbackInput,
  store: SlackBotInstallStore = PRISMA_SLACK_BOT_INSTALL_STORE,
): Promise<SlackInstallCallbackResult> {
  const state = input.params.get('state');
  if (!state) return completeStatelessInstall(input);

  const inspected = inspectSlackInstallState(state, input.now ?? new Date());
  if (inspected.kind !== 'verified') {
    return refuse('state_unverified', 'failed', null);
  }
  const { payload, freshness } = inspected;
  if (!sameUrl(payload.redirectUri, input.callbackUrl)) {
    return refuse('redirect_mismatch', 'failed', null);
  }
  const frontendOrigin = resolveTrustedOrigin(payload.frontendOrigin);
  if (freshness === 'expired') {
    return refuse('state_expired', 'expired', frontendOrigin);
  }
  if (freshness === 'future') {
    return refuse('state_future', 'failed', frontendOrigin);
  }
  if (!matchesSlackInstallNonce(payload, input.stateCookie)) {
    return refuse('nonce_mismatch', 'failed', frontendOrigin);
  }

  const status = await exchangeAndStore(
    input.params,
    payload.redirectUri,
    store,
  );
  return { kind: 'done', status, frontendOrigin };
}

/**
 * Exchanges the code with the signed `redirectUri` (Slack rejects any other)
 * and stores the bot install.
 */
async function exchangeAndStore(
  params: URLSearchParams,
  redirectUri: string,
  store: SlackBotInstallStore,
): Promise<SlackInstallStatus> {
  const error = params.get('error');
  if (error) return errorStatus(error);
  const code = params.get('code');
  const config = readSlackInstallConfig();
  if (!code || !config) return 'failed';

  let body: unknown;
  let httpStatus: number;
  try {
    const response = await fetch(SLACK_OAUTH_ACCESS_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
        redirect_uri: redirectUri,
      }),
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    });
    httpStatus = response.status;
    body = await response.json();
  } catch (exchangeError) {
    log.error('Slack install code exchange failed', { error: exchangeError });
    return 'failed';
  }
  if (readField(body, 'ok') !== true) {
    const slackError = readField(body, 'error');
    log.warn('Slack install code exchange was rejected', {
      slackError:
        slackError === undefined ? `http_${httpStatus}` : String(slackError),
    });
    return 'failed';
  }
  return storeInstallResponse(body, store);
}

/**
 * The callback's 303: to `/slack?status=` on the attempt's origin (or the
 * fallback), or, for an install started inside Slack, to `restartUrl`.
 * Always clears the nonce cookie at the callback path.
 */
export function slackInstallCallbackResponse(
  result: SlackInstallCallbackResult,
  options: {
    readonly fallbackOrigin: string;
    readonly restartUrl: string;
    readonly callbackUrl: string;
  },
): Response {
  const location =
    result.kind === 'restart'
      ? options.restartUrl
      : slackInstallPageUrl(
          result.frontendOrigin ?? options.fallbackOrigin,
          result.status,
        );
  const callback = new URL(options.callbackUrl);
  const headers = new Headers(REDIRECT_HEADERS);
  headers.set('Location', location);
  headers.append(
    'set-cookie',
    serializeSlackLinkStateCookie({
      name: SLACK_INSTALL_STATE_COOKIE,
      value: '',
      path: callback.pathname,
      maxAgeSeconds: 0,
      secure: callback.protocol === 'https:',
    }),
  );
  return new Response(null, { status: 303, headers });
}
