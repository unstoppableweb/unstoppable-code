// ---------------------------------------------------------------------------
// The one way to get a workspace's Linear app token (CAN-10228).
//
// Linear access tokens live 24 hours; a refresh returns a new access token
// and a new refresh token (30 days). `getLinearAppToken` returns a token
// valid for at least `LINEAR_TOKEN_REFRESH_MARGIN_MS` more, refreshing first
// when needed. Receiving webhooks never needs a token; replies and the agent
// session ack do.
//
// One refresh runs per workspace at a time across every process: it holds the
// install's row lock, re-reads the row under it, and skips Linear when another
// holder already refreshed. Callers in one process also share one in-flight
// refresh. A refresh token Linear refuses (`invalid_grant`) disables the
// install, and a Linear admin must install the app again. Any other failure
// keeps the stored pair: Linear accepts the old refresh token again for 30
// minutes, so a lost answer is retried. Nothing here logs a token.
// ---------------------------------------------------------------------------

import 'server-only';
import { loggerFor } from '@/lib/logger';
import { readLinearAppConfig, type LinearAppConfig } from './config';
import {
  decryptLinearToken,
  encryptLinearTokenPair,
  PRISMA_LINEAR_APP_INSTALL_STORE,
  type LinearAppInstallRow,
  type LinearAppInstallStore,
} from './installs';
import { refreshLinearToken, type LinearFetch } from './oauth';

const log = loggerFor('linear-app/app-token');

/** A token closer than this to its expiry is refreshed before use. */
export const LINEAR_TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;

export interface LinearAppToken {
  readonly accessToken: string;
  readonly appUserId: string;
  readonly scopes: readonly string[];
}

/** The token expired and could not be refreshed; the install stays enabled. */
export class LinearAppTokenRefreshError extends Error {
  override readonly name = 'LinearAppTokenRefreshError';
}

export interface GetLinearAppTokenOptions {
  /** Replaced only in tests. */
  readonly store?: LinearAppInstallStore;
  readonly config?: () => LinearAppConfig | null;
  readonly fetch?: LinearFetch;
  readonly now?: () => Date;
}

type RowState =
  | { readonly kind: 'none' }
  | { readonly kind: 'fresh'; readonly token: LinearAppToken }
  | {
      readonly kind: 'refresh';
      readonly row: LinearAppInstallRow;
      readonly refreshTokenEnc: string;
      readonly keyVersion: string;
    };

function stateOf(
  organizationId: string,
  clientId: string,
  row: LinearAppInstallRow | null,
  now: Date,
): RowState {
  if (
    row === null ||
    row.disabledAt !== null ||
    row.accessTokenEnc === null ||
    row.refreshTokenEnc === null ||
    row.keyVersion === null ||
    row.tokenExpiresAt === null
  )
    return { kind: 'none' };
  if (
    row.tokenExpiresAt.getTime() - now.getTime() <=
    LINEAR_TOKEN_REFRESH_MARGIN_MS
  )
    return {
      kind: 'refresh',
      row,
      refreshTokenEnc: row.refreshTokenEnc,
      keyVersion: row.keyVersion,
    };
  return {
    kind: 'fresh',
    token: tokenOf(
      organizationId,
      clientId,
      row,
      row.accessTokenEnc,
      row.keyVersion,
    ),
  };
}

function tokenOf(
  organizationId: string,
  clientId: string,
  row: LinearAppInstallRow,
  accessTokenEnc: string,
  keyVersion: string,
): LinearAppToken {
  return {
    accessToken: decryptLinearToken(
      organizationId,
      clientId,
      'access',
      accessTokenEnc,
      keyVersion,
    ),
    appUserId: row.appUserId,
    scopes: row.scopes,
  };
}

async function refreshUnderLock(
  store: LinearAppInstallStore,
  config: LinearAppConfig,
  organizationId: string,
  fetchImpl: LinearFetch,
  now: () => Date,
): Promise<LinearAppToken | null> {
  const { clientId } = config;
  const ids = { organizationId };
  const outcome = await store.withRefreshLock(
    organizationId,
    clientId,
    async (locked) => {
      const state = stateOf(organizationId, clientId, locked.row, now());
      // `fresh`: another holder refreshed while this caller waited.
      if (state.kind !== 'refresh') return state;
      const response = await refreshLinearToken(
        fetchImpl,
        config,
        decryptLinearToken(
          organizationId,
          clientId,
          'refresh',
          state.refreshTokenEnc,
          state.keyVersion,
        ),
      );
      if (response.kind === 'dead') {
        await locked.disable('refresh_token_invalid', now());
        return { kind: 'disabled' } as const;
      }
      if (response.kind === 'failed') return state;
      const { grant } = response;
      await locked.saveRefreshed(
        encryptLinearTokenPair(organizationId, clientId, {
          accessToken: grant.accessToken,
          refreshToken: grant.refreshToken,
          tokenExpiresAt: new Date(
            now().getTime() + grant.expiresInSeconds * 1000,
          ),
        }),
      );
      return {
        kind: 'refreshed',
        token: {
          accessToken: grant.accessToken,
          appUserId: state.row.appUserId,
          scopes: state.row.scopes,
        },
      } as const;
    },
  );
  switch (outcome.kind) {
    case 'none':
      return null;
    case 'fresh':
      return outcome.token;
    case 'refreshed':
      log.info('Linear app token refreshed', ids);
      return outcome.token;
    case 'disabled':
      log.warn('Linear refused the app refresh token; install disabled', ids);
      return null;
    case 'refresh': {
      // The refresh failed; the current token while it has not expired.
      const { row } = outcome;
      if (
        row.tokenExpiresAt !== null &&
        row.accessTokenEnc !== null &&
        row.tokenExpiresAt.getTime() > now().getTime()
      ) {
        log.warn(
          'Linear app token refresh failed; using the current token',
          ids,
        );
        return tokenOf(
          organizationId,
          clientId,
          row,
          row.accessTokenEnc,
          outcome.keyVersion,
        );
      }
      log.error('Linear app token refresh failed', ids);
      throw new LinearAppTokenRefreshError('linear_token_refresh_failed');
    }
  }
}

/** Single-flight refreshes per store and workspace, within this process. */
const inFlight = new WeakMap<
  LinearAppInstallStore,
  Map<string, Promise<LinearAppToken | null>>
>();

/**
 * The workspace's app token, valid for at least
 * `LINEAR_TOKEN_REFRESH_MARGIN_MS` more, or `null` when the app is not
 * configured or has no enabled install there. Throws
 * `LinearAppTokenRefreshError` when an expired token could not be refreshed,
 * and on a missing encryption key, a foreign envelope, or a database error
 * (including no free connection for the refresh lock).
 */
export async function getLinearAppToken(
  organizationId: string,
  options: GetLinearAppTokenOptions = {},
): Promise<LinearAppToken | null> {
  const config = (options.config ?? readLinearAppConfig)();
  if (config === null) return null;
  const store = options.store ?? PRISMA_LINEAR_APP_INSTALL_STORE;
  const now = options.now ?? ((): Date => new Date());
  const state = stateOf(
    organizationId,
    config.clientId,
    await store.read(organizationId, config.clientId),
    now(),
  );
  if (state.kind === 'none') return null;
  if (state.kind === 'fresh') return state.token;

  const pending = inFlight.get(store) ?? new Map();
  inFlight.set(store, pending);
  const key = `${config.clientId}/${organizationId}`;
  const existing = pending.get(key);
  if (existing !== undefined) return existing;
  const refresh = refreshUnderLock(
    store,
    config,
    organizationId,
    options.fetch ?? ((input, init) => fetch(input, init)),
    now,
  ).finally(() => {
    pending.delete(key);
  });
  pending.set(key, refresh);
  return refresh;
}
