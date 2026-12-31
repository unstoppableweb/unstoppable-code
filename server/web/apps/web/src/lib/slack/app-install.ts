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
export const SLACK_CONNECT_PAGE_PATH = '/slack/connect';
const SLACK_INSTALL_CALLBACK_API_PATH = '/slack/callback';
const SLACK_INSTALL_START_API_PATH = '/slack/install';
export const SLACK_INSTALL_CALLBACK_SAME_ORIGIN_PATH = `${LOCAL_BACKEND_API_BASE}${SLACK_INSTALL_CALLBACK_API_PATH}`;
export const SLACK_INSTALL_CALLBACK_ROUTE_SUFFIX =
  SLACK_INSTALL_CALLBACK_API_PATH;
export const SLACK_INSTALL_FROM_PARAM = 'from';

const EXCHANGE_TIMEOUT_MS = 10_000;

export type SlackInstallStatus =
  | 'installed'
  | 'cancelled'
  | 'failed'
  | 'expired'
  | 'forwarded';

const REDIRECT_HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'X-Robots-Tag': 'noindex',
} as const;

export function slackInstallCallbackUrl(origin: URL): string {
  return new URL(
    `${resolveBackendApiBase()}${SLACK_INSTALL_CALLBACK_API_PATH}`,
    origin,
  ).toString();
}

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

function readExpiresIn(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  return typeof value === 'number' ? value : Number.NaN;
}

function parseScopes(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  return value
    .split(',')
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0);
}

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
      appId: nonEmptyString(readField(body, 'app_id')) ?? '',
      botUserId: nonEmptyString(readField(body, 'bot_user_id')) ?? '',
      botToken,
      refreshToken: nonEmptyString(readField(body, 'refresh_token')) ?? null,
      expiresInSeconds: readExpiresIn(readField(body, 'expires_in')),
      scopes: parseScopes(readField(body, 'scope')),
    },
  };
}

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
      readonly frontendOrigin: string | null;
    }
  | { readonly kind: 'restart' };

export interface SlackInstallCallbackInput {
  readonly params: URLSearchParams;
  readonly stateCookie: string | null;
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
  if (isLinkSecretShape(input.stateCookie)) {
    return refuse('stateless_loop', 'failed', null);
  }
  log.info('Slack install callback restarting', {
    reason: 'stateless_restart',
  });
  return { kind: 'restart' };
}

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
