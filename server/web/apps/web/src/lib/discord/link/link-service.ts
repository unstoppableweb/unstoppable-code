import 'server-only';
import type {
  AccountDiscordLinkStartResult,
  DiscordLinkOutcome,
} from '@canopy/protocol/settings/account-discord-link';
import { loggerFor } from '@/lib/logger';
import { discordSignInUrl } from '@/lib/messaging-channels/adapters/discord/adapter';
import {
  isDiscordSnowflake,
  snowflakeField,
  type DiscordFetch,
} from '@/lib/messaging-channels/adapters/discord/rest';
import type { OAuthServerIdentity } from '@/lib/oauth-server/issuer';
import type { PolicyToolCatalog } from '@/lib/oauth-server/contract';
import { buildSlackConnectionPolicy } from '@/lib/slack/link/connection-policy';
import {
  hashLinkSecret,
  isLinkSecretShape,
  mintLinkSecret,
} from '@/lib/slack/link/tokens';
import type { DiscordConfig } from '../config';
import type { DiscordLinkStore } from './link-store';

const log = loggerFor('discord/link');

export const DISCORD_LINK_ATTEMPT_TTL_MS = 10 * 60_000;
export const DISCORD_LINK_PENDING_CAP = 5;

const DISCORD_TOKEN_URL = 'https://discord.com/api/v10/oauth2/token';
const DISCORD_REVOKE_URL = 'https://discord.com/api/v10/oauth2/token/revoke';
const EXCHANGE_TIMEOUT_MS = 5_000;

export interface DiscordLinkStartDeps {
  readonly store: DiscordLinkStore;
  readonly config: () => DiscordConfig | null;
  readonly redirectUri: () => string | null;
  readonly now?: () => Date;
}

export async function startDiscordLink(
  input: { readonly userId: number; readonly remoteId: string },
  deps: DiscordLinkStartDeps,
): Promise<AccountDiscordLinkStartResult | null> {
  const config = deps.config();
  const redirectUri = deps.redirectUri();
  if (config === null || redirectUri === null) return null;
  const now = deps.now?.() ?? new Date();
  const computer = await deps.store.findComputer(input.userId, {
    remoteId: input.remoteId,
  });
  if (computer === null || !computer.paired)
    return { ok: false, reason: 'computer_not_paired' };
  if (
    (await deps.store.countPendingAttempts(input.userId, now)) >=
    DISCORD_LINK_PENDING_CAP
  )
    return { ok: false, reason: 'too_many_attempts' };
  const state = mintLinkSecret();
  await deps.store.createAttempt(
    {
      channel: 'discord',
      flow: 'oauth',
      stateHash: hashLinkSecret(state),
      nonceHash: null,
      userId: input.userId,
      sessionId: null,
      realm: config.applicationId,
      agentRemoteIdentityId: computer.agentRemoteIdentityId,
      expiresAt: new Date(now.getTime() + DISCORD_LINK_ATTEMPT_TTL_MS),
      redirectUri,
    },
    now,
  );
  return {
    ok: true,
    authorizeUrl: discordSignInUrl({
      applicationId: config.applicationId,
      redirectUri,
      state,
    }),
  };
}

export interface DiscordLinkSession {
  readonly userId: number;
  readonly userExternalId: string;
}

export interface DiscordLinkCallbackDeps {
  readonly store: DiscordLinkStore;
  readonly config: () => DiscordConfig | null;
  readonly redirectUri: () => string | null;
  readonly fetch: DiscordFetch;
  readonly gateEnabled: () => Promise<boolean>;
  readonly identity: () => OAuthServerIdentity | null;
  readonly catalog: PolicyToolCatalog;
  readonly now?: () => Date;
}

function refuse(
  outcome: DiscordLinkOutcome,
  reason: string,
): DiscordLinkOutcome {
  log.warn('discord.link.refused', { outcome, reason });
  return outcome;
}

async function exchangeCode(
  deps: DiscordLinkCallbackDeps,
  config: DiscordConfig,
  code: string,
  redirectUri: string,
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EXCHANGE_TIMEOUT_MS);
  try {
    const response = await deps.fetch(DISCORD_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${Buffer.from(`${config.applicationId}:${config.clientSecret}`).toString('base64')}`,
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
      }).toString(),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    if (typeof body !== 'object' || body === null) return null;
    const token: unknown = Reflect.get(body, 'access_token');
    const scope: unknown = Reflect.get(body, 'scope');
    if (typeof token !== 'string' || token === '' || scope !== 'identify')
      return null;
    return token;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function revokeToken(
  deps: DiscordLinkCallbackDeps,
  config: DiscordConfig,
  token: string,
): Promise<void> {
  try {
    await deps.fetch(DISCORD_REVOKE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${Buffer.from(`${config.applicationId}:${config.clientSecret}`).toString('base64')}`,
      },
      body: new URLSearchParams({
        token,
        token_type_hint: 'access_token',
      }).toString(),
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    });
  } catch {}
}

export async function completeDiscordLink(
  input: {
    readonly params: URLSearchParams;
    readonly session: DiscordLinkSession;
  },
  deps: DiscordLinkCallbackDeps,
): Promise<DiscordLinkOutcome> {
  const now = deps.now?.() ?? new Date();
  const config = deps.config();
  const configuredRedirectUri = deps.redirectUri();
  if (config === null || configuredRedirectUri === null)
    return refuse('unavailable', 'not_configured');
  const state = input.params.get('state');
  if (!isLinkSecretShape(state)) return refuse('failed', 'state_invalid');
  const attempt = await deps.store.consumeAttempt(hashLinkSecret(state), now);
  if (attempt === null) return refuse('expired', 'attempt_unknown');
  if (attempt.userId !== input.session.userId)
    return refuse('wrong_account', 'session_mismatch');
  if (
    attempt.flow !== 'oauth' ||
    attempt.realm !== config.applicationId ||
    attempt.agentRemoteIdentityId === null
  )
    return refuse('failed', 'attempt_mismatch');
  const redirectUri = attempt.redirectUri ?? configuredRedirectUri;
  const discordError = input.params.get('error');
  if (discordError !== null)
    return discordError === 'access_denied'
      ? refuse('cancelled', 'access_denied')
      : refuse('failed', 'discord_error');
  const code = input.params.get('code');
  if (code === null || code === '' || code.length > 256)
    return refuse('failed', 'code_missing');

  const token = await exchangeCode(deps, config, code, redirectUri);
  if (token === null) return refuse('failed', 'exchange_failed');
  const user = await readSignedInUser(deps, token);
  await revokeToken(deps, config, token);
  if (user === null) return refuse('failed', 'identity_unreadable');

  const computer = await deps.store.findComputer(attempt.userId, {
    agentRemoteIdentityId: attempt.agentRemoteIdentityId,
  });
  if (computer === null || !computer.paired)
    return refuse('failed', 'computer_unpaired');
  if (!(await deps.gateEnabled())) return refuse('unavailable', 'gate_off');
  const identity = deps.identity();
  if (identity === null) return refuse('unavailable', 'identity_missing');
  const policy = buildSlackConnectionPolicy(computer.remoteId, deps.catalog);
  if (policy === null) return refuse('failed', 'policy_over_bound');
  try {
    await deps.store.ensureFirstPartyClient();
    const committed = await deps.store.commitLink({
      userId: attempt.userId,
      userExternalId: input.session.userExternalId,
      applicationId: config.applicationId,
      discordUserId: user,
      computer: {
        agentRemoteIdentityId: computer.agentRemoteIdentityId,
        remoteId: computer.remoteId,
      },
      connection: {
        brand: identity.brand,
        resourceUrl: identity.resources.tasks,
        issuerUrl: identity.issuer.issuerUrl,
        redirectUri,
        policy,
        catalog: deps.catalog,
      },
      now,
    });
    if (!committed.ok)
      return committed.reason === 'client_disabled'
        ? refuse('unavailable', 'client_disabled')
        : refuse('failed', 'connection_refused');
    log.info('discord.link.linked', {
      superseded: String(committed.superseded),
    });
    return 'linked';
  } catch (error) {
    log.error('discord.link.commit_failed', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return 'failed';
  }
}

async function readSignedInUser(
  deps: DiscordLinkCallbackDeps,
  token: string,
): Promise<string | null> {
  try {
    const response = await deps.fetch('https://discord.com/api/v10/users/@me', {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    const id = snowflakeField(body, 'id');
    return id !== null && isDiscordSnowflake(id) ? id : null;
  } catch {
    return null;
  }
}
