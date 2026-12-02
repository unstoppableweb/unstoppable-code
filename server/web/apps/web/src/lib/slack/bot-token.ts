// ---------------------------------------------------------------------------
// The one way to get a workspace's Slack bot token (CAN-7603).
//
// The Slack app rotates tokens: a bot token expires about 12 hours after it is
// issued, and `oauth.v2.access` with `grant_type=refresh_token` returns a new
// bot token and a new refresh token, invalidating the old refresh token.
// Everything that posts as the bot (the web server, the Slack worker) calls
// `getSlackBotToken`, which returns a token valid for at least
// `SLACK_BOT_TOKEN_REFRESH_MARGIN_MS` more, refreshing it first when needed.
//
// One refresh runs per workspace at a time across every process: the refresh
// holds the install's row lock (`withRefreshLock`), re-reads the row under it,
// and skips the Slack call when another holder already refreshed. Callers in
// one process also share a single in-flight refresh. An unusable refresh
// token or a deleted Slack workspace disables the install.
// Any other failure keeps the stored pair; the caller gets the current token
// while it is still unexpired, and an error after that.
//
// If Slack rotates the pair but the save then fails (or the response is lost),
// the stored refresh token is spent: the next refresh is rejected and disables
// the install, and the workspace must reinstall. Nothing here logs a token.
// ---------------------------------------------------------------------------

import 'server-only';
import { loggerFor } from '@/lib/logger';
import { readSlackInstallConfig } from '@/lib/slack/config';
import {
  decryptSlackBotToken,
  encryptSlackBotTokenPair,
  PRISMA_SLACK_BOT_INSTALL_STORE,
  type SlackBotInstallRow,
  type SlackBotInstallStore,
} from '@/lib/slack/bot-installs';
import {
  requestSlackTokenRefresh,
  SLACK_BOT_TOKEN_REFRESH_MARGIN_MS,
  type SlackBotTokenRefreshFailure,
} from '@/lib/slack/token-refresh';

const log = loggerFor('slack/bot-token');

export interface SlackBotToken {
  readonly botToken: string;
  readonly botUserId: string;
  readonly scopes: readonly string[];
}

/** The token expired and could not be refreshed; the install stays enabled. */
export class SlackBotTokenRefreshError extends Error {
  override readonly name = 'SlackBotTokenRefreshError';
  readonly code: SlackBotTokenRefreshFailure;

  constructor(code: SlackBotTokenRefreshFailure) {
    super(`slack_token_refresh_${code}`);
    this.code = code;
  }
}

export interface GetSlackBotTokenOptions {
  /** Replaced only in tests. */
  readonly store?: SlackBotInstallStore;
  readonly now?: () => Date;
}

type RowState =
  | { readonly kind: 'none' }
  | { readonly kind: 'fresh'; readonly token: SlackBotToken }
  | {
      readonly kind: 'refresh';
      readonly botUserId: string;
      readonly scopes: readonly string[];
      readonly refreshTokenEnc: string;
      readonly botTokenEnc: string;
      readonly keyVersion: string;
      readonly expiresAt: Date;
    };

function stateOf(
  teamId: string,
  appId: string,
  row: SlackBotInstallRow | null,
  now: Date,
): RowState {
  if (
    row === null ||
    row.disabledAt !== null ||
    row.botTokenEnc === null ||
    row.keyVersion === null
  ) {
    return { kind: 'none' };
  }
  const expiresAt = row.tokenExpiresAt;
  if (
    expiresAt !== null &&
    row.refreshTokenEnc !== null &&
    expiresAt.getTime() - now.getTime() <= SLACK_BOT_TOKEN_REFRESH_MARGIN_MS
  ) {
    return {
      kind: 'refresh',
      botUserId: row.botUserId,
      scopes: row.scopes,
      refreshTokenEnc: row.refreshTokenEnc,
      botTokenEnc: row.botTokenEnc,
      keyVersion: row.keyVersion,
      expiresAt,
    };
  }
  return {
    kind: 'fresh',
    token: {
      botToken: decryptSlackBotToken(
        teamId,
        appId,
        'bot',
        row.botTokenEnc,
        row.keyVersion,
      ),
      botUserId: row.botUserId,
      scopes: row.scopes,
    },
  };
}

type RefreshOutcome =
  | { readonly kind: 'token'; readonly token: SlackBotToken | null }
  | { readonly kind: 'refreshed'; readonly token: SlackBotToken }
  | { readonly kind: 'disabled'; readonly slackError: string }
  | {
      readonly kind: 'failed';
      readonly code: SlackBotTokenRefreshFailure;
      readonly slackError?: string;
      /** The current token while it has not expired yet. */
      readonly stillValid: SlackBotToken | null;
    };

async function refreshUnderLock(
  store: SlackBotInstallStore,
  teamId: string,
  appId: string,
  now: () => Date,
): Promise<SlackBotToken | null> {
  const outcome = await store.withRefreshLock(
    teamId,
    appId,
    async (locked): Promise<RefreshOutcome> => {
      const at = now();
      const state = stateOf(teamId, appId, locked.row, at);
      if (state.kind === 'none') return { kind: 'token', token: null };
      // Another holder refreshed while this caller waited for the lock.
      if (state.kind === 'fresh') return { kind: 'token', token: state.token };
      const { botUserId, scopes } = state;
      const response = await requestSlackTokenRefresh(
        readSlackInstallConfig(),
        decryptSlackBotToken(
          teamId,
          appId,
          'refresh',
          state.refreshTokenEnc,
          state.keyVersion,
        ),
      );
      if (response.kind === 'dead') {
        await locked.disable('refresh_token_invalid', now());
        return { kind: 'disabled', slackError: response.slackError };
      }
      if (response.kind === 'failed') {
        return {
          kind: 'failed',
          code: response.code,
          ...(response.slackError === undefined
            ? {}
            : { slackError: response.slackError }),
          stillValid:
            state.expiresAt.getTime() > now().getTime()
              ? {
                  botToken: decryptSlackBotToken(
                    teamId,
                    appId,
                    'bot',
                    state.botTokenEnc,
                    state.keyVersion,
                  ),
                  botUserId,
                  scopes,
                }
              : null,
        };
      }
      await locked.saveRefreshed(
        encryptSlackBotTokenPair(teamId, appId, {
          botToken: response.botToken,
          refreshToken: response.refreshToken,
          tokenExpiresAt: new Date(
            now().getTime() + response.expiresInSeconds * 1000,
          ),
        }),
      );
      return {
        kind: 'refreshed',
        token: { botToken: response.botToken, botUserId, scopes },
      };
    },
  );
  const ids = { teamId, appId };
  switch (outcome.kind) {
    case 'token':
      return outcome.token;
    case 'refreshed':
      log.info('Slack bot token refreshed', ids);
      return outcome.token;
    case 'disabled':
      log.warn('Slack refused the bot refresh token; install disabled', {
        ...ids,
        slackError: outcome.slackError,
      });
      return null;
    case 'failed': {
      const fields = {
        ...ids,
        code: outcome.code,
        ...(outcome.slackError === undefined
          ? {}
          : { slackError: outcome.slackError }),
      };
      if (outcome.stillValid !== null) {
        log.warn(
          'Slack bot token refresh failed; using the current token',
          fields,
        );
        return outcome.stillValid;
      }
      log.error('Slack bot token refresh failed', fields);
      throw new SlackBotTokenRefreshError(outcome.code);
    }
  }
}

/**
 * The workspace's bot token while it is valid for at least
 * `SLACK_BOT_TOKEN_REFRESH_MARGIN_MS` more, else `null`. Never refreshes, so
 * it never rotates the token or disables the install: for reads that can
 * skip a call, such as naming an install for the settings card (CAN-8455).
 * Throws on a missing encryption key or a foreign envelope.
 */
export async function peekSlackBotToken(
  teamId: string,
  appId: string,
  options: GetSlackBotTokenOptions = {},
): Promise<SlackBotToken | null> {
  const store = options.store ?? PRISMA_SLACK_BOT_INSTALL_STORE;
  const now = options.now ?? ((): Date => new Date());
  const state = stateOf(teamId, appId, await store.read(teamId, appId), now());
  return state.kind === 'fresh' ? state.token : null;
}

/** Single-flight refreshes per store and workspace, within this process. */
const inFlight = new WeakMap<
  SlackBotInstallStore,
  Map<string, Promise<SlackBotToken | null>>
>();

/**
 * The workspace's bot token, valid for at least
 * `SLACK_BOT_TOKEN_REFRESH_MARGIN_MS` more, or `null` when no enabled install
 * exists (never installed, uninstalled, or its refresh token was refused).
 * Throws `SlackBotTokenRefreshError` when an expired token could not be
 * refreshed, and on a missing encryption key or a foreign envelope.
 */
export async function getSlackBotToken(
  teamId: string,
  appId: string,
  options: GetSlackBotTokenOptions = {},
): Promise<SlackBotToken | null> {
  const store = options.store ?? PRISMA_SLACK_BOT_INSTALL_STORE;
  const now = options.now ?? ((): Date => new Date());
  const state = stateOf(teamId, appId, await store.read(teamId, appId), now());
  if (state.kind === 'none') return null;
  if (state.kind === 'fresh') return state.token;

  const pending = inFlight.get(store) ?? new Map();
  inFlight.set(store, pending);
  const key = `${teamId}/${appId}`;
  const existing = pending.get(key);
  if (existing !== undefined) return existing;
  const refresh = refreshUnderLock(store, teamId, appId, now).finally(() => {
    pending.delete(key);
  });
  pending.set(key, refresh);
  return refresh;
}
