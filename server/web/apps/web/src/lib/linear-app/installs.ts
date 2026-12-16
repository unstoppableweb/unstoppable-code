// ---------------------------------------------------------------------------
// The "Unstoppable" Linear app's install in each Linear workspace (CAN-10228).
//
// The install callback saves the token pair Linear returns, envelope-encrypted
// with its AAD bound to the organization, the OAuth client and the token kind,
// so a row's ciphertext cannot be replayed under another workspace, another
// app or as the other token. `app-token.ts` refreshes the pair under the row
// lock. A reinstall replaces the tokens and re-enables the row; a disable
// (`app_revoked`, a rejected refresh token) clears them and keeps the row,
// and drops the workspace's queued trigger events in the same transaction
// (CAN-10229).
// Nothing here logs, and no error or return value carries a token.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';
import { dropQueuedBotTriggerEventsInTx } from '@/lib/bot-triggers/outbox';
import { isLinearId } from './config';

export type LinearInstallDisabledReason =
  | 'app_revoked'
  | 'refresh_token_invalid';

/** A stored install, tokens as ciphertext. */
export interface LinearAppInstallRow {
  readonly appUserId: string;
  readonly accessTokenEnc: string | null;
  readonly refreshTokenEnc: string | null;
  readonly keyVersion: string | null;
  readonly tokenExpiresAt: Date | null;
  readonly scopes: readonly string[];
  readonly disabledAt: Date | null;
}

/** A token pair, as ciphertext. */
export interface LinearTokenPairRecord {
  readonly accessTokenEnc: string;
  readonly refreshTokenEnc: string;
  readonly keyVersion: string;
  readonly tokenExpiresAt: Date;
}

/** The install as read under its row lock, held until the callback settles. */
export interface LockedLinearAppInstall {
  readonly row: LinearAppInstallRow | null;
  saveRefreshed(tokens: LinearTokenPairRecord): Promise<void>;
  disable(reason: LinearInstallDisabledReason, at: Date): Promise<void>;
}

/** Where installs are kept, as ciphertext; Postgres outside tests. */
export interface LinearAppInstallStore {
  read(
    organizationId: string,
    clientId: string,
  ): Promise<LinearAppInstallRow | null>;
  /** Creates the row, or replaces its tokens and re-enables it. */
  upsert(record: {
    readonly organizationId: string;
    readonly clientId: string;
    readonly appUserId: string;
    readonly tokens: LinearTokenPairRecord;
    readonly scopes: readonly string[];
    readonly installedAt: Date;
  }): Promise<void>;
  /**
   * Clears an enabled row's tokens, keeping the first reason on a repeat,
   * and drops the workspace's queued trigger events, atomically.
   */
  disable(
    organizationId: string,
    clientId: string,
    reason: LinearInstallDisabledReason,
    at: Date,
  ): Promise<void>;
  /**
   * Runs `fn` holding the install's row lock, which excludes every other
   * refresh and the install upsert in every process, until `fn` settles.
   */
  withRefreshLock<T>(
    organizationId: string,
    clientId: string,
    fn: (locked: LockedLinearAppInstall) => Promise<T>,
  ): Promise<T>;
}

type TokenKind = 'access' | 'refresh';

function aadOf(
  organizationId: string,
  clientId: string,
  kind: TokenKind,
): string {
  return ['linear-app-install', organizationId, clientId, kind].join(
    AAD_FIELD_SEPARATOR,
  );
}

/** Encrypts a token pair for the workspace under the active key. */
export function encryptLinearTokenPair(
  organizationId: string,
  clientId: string,
  tokens: {
    readonly accessToken: string;
    readonly refreshToken: string;
    readonly tokenExpiresAt: Date;
  },
): LinearTokenPairRecord {
  const access = encryptSecret(
    tokens.accessToken,
    aadOf(organizationId, clientId, 'access'),
  );
  const refresh = encryptSecret(
    tokens.refreshToken,
    aadOf(organizationId, clientId, 'refresh'),
  );
  if (access.keyVersion !== refresh.keyVersion)
    throw new Error('linear_token_key_changed');
  return {
    accessTokenEnc: access.envelope,
    refreshTokenEnc: refresh.envelope,
    keyVersion: access.keyVersion,
    tokenExpiresAt: tokens.tokenExpiresAt,
  };
}

/**
 * Decrypts one of the row's tokens, in memory only. Throws on a missing key
 * or an envelope that does not belong to this workspace, app and kind.
 */
export function decryptLinearToken(
  organizationId: string,
  clientId: string,
  kind: TokenKind,
  envelope: string,
  keyVersion: string,
): string {
  return decryptSecret(
    envelope,
    keyVersion,
    aadOf(organizationId, clientId, kind),
  );
}

export interface LinearAppInstallInput {
  readonly organizationId: string;
  readonly clientId: string;
  readonly appUserId: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresInSeconds: number;
  readonly scopes: readonly string[];
}

/** Saves the workspace's install. Throws `invalid_linear_install` on bad input. */
export async function saveLinearAppInstall(
  store: LinearAppInstallStore,
  install: LinearAppInstallInput,
  now: Date,
): Promise<void> {
  if (
    !isLinearId(install.organizationId) ||
    !isLinearId(install.clientId) ||
    !isLinearId(install.appUserId) ||
    install.accessToken === '' ||
    install.refreshToken === '' ||
    !Number.isSafeInteger(install.expiresInSeconds) ||
    install.expiresInSeconds <= 0
  )
    throw new Error('invalid_linear_install');
  await store.upsert({
    organizationId: install.organizationId,
    clientId: install.clientId,
    appUserId: install.appUserId,
    tokens: encryptLinearTokenPair(install.organizationId, install.clientId, {
      accessToken: install.accessToken,
      refreshToken: install.refreshToken,
      tokenExpiresAt: new Date(now.getTime() + install.expiresInSeconds * 1000),
    }),
    scopes: install.scopes,
    installedAt: now,
  });
}

/**
 * Disables the workspace's install and drops its queued trigger events, in
 * one transaction (CAN-10220 R7). Idempotent; with no install it only drops.
 * Linear's `OAuthApp` `revoked` webhook calls it (CAN-10229).
 */
export async function disableLinearInstall(
  store: LinearAppInstallStore,
  target: {
    readonly organizationId: string;
    readonly clientId: string;
    readonly reason: LinearInstallDisabledReason;
  },
  now: Date = new Date(),
): Promise<void> {
  await store.disable(
    target.organizationId,
    target.clientId,
    target.reason,
    now,
  );
}

/** Whether the workspace has the app installed and enabled. */
export async function hasEnabledLinearInstall(
  store: LinearAppInstallStore,
  organizationId: string,
  clientId: string,
): Promise<boolean> {
  const row = await store.read(organizationId, clientId);
  return row !== null && row.disabledAt === null && row.accessTokenEnc !== null;
}

const ROW_SELECT = {
  appUserId: true,
  accessTokenEnc: true,
  refreshTokenEnc: true,
  keyVersion: true,
  tokenExpiresAt: true,
  scopes: true,
  disabledAt: true,
} as const;

function disabledData(
  reason: LinearInstallDisabledReason,
  at: Date,
): {
  accessTokenEnc: null;
  refreshTokenEnc: null;
  keyVersion: null;
  tokenExpiresAt: null;
  disabledAt: Date;
  disabledReason: LinearInstallDisabledReason;
} {
  return {
    accessTokenEnc: null,
    refreshTokenEnc: null,
    keyVersion: null,
    tokenExpiresAt: null,
    disabledAt: at,
    disabledReason: reason,
  };
}

/**
 * Holds the row lock across Linear's refresh call, whose own timeout
 * (10 seconds) sits well inside `timeout`, so a slow answer does not roll
 * back a rotation Linear has already made.
 */
const REFRESH_TRANSACTION = { maxWait: 5_000, timeout: 30_000 } as const;

export const PRISMA_LINEAR_APP_INSTALL_STORE: LinearAppInstallStore = {
  read: async (organizationId, clientId) => {
    const { prisma } = await import('@/lib/prisma');
    return prisma.linearAppInstall.findUnique({
      where: { organizationId_clientId: { organizationId, clientId } },
      select: ROW_SELECT,
    });
  },
  upsert: async (record) => {
    const { prisma } = await import('@/lib/prisma');
    const fields = {
      appUserId: record.appUserId,
      ...record.tokens,
      scopes: [...record.scopes],
      installedAt: record.installedAt,
    };
    await prisma.linearAppInstall.upsert({
      where: {
        organizationId_clientId: {
          organizationId: record.organizationId,
          clientId: record.clientId,
        },
      },
      create: {
        organizationId: record.organizationId,
        clientId: record.clientId,
        ...fields,
      },
      update: { ...fields, disabledAt: null, disabledReason: null },
    });
  },
  disable: async (organizationId, clientId, reason, at) => {
    const { prisma } = await import('@/lib/prisma');
    await prisma.$transaction(async (tx) => {
      await tx.linearAppInstall.updateMany({
        where: { organizationId, clientId, disabledAt: null },
        data: disabledData(reason, at),
      });
      await dropQueuedBotTriggerEventsInTx(tx, {
        source: 'linear',
        realm: organizationId,
        reason: 'uninstalled',
      });
    });
  },
  withRefreshLock: async (organizationId, clientId, fn) => {
    const { prisma } = await import('@/lib/prisma');
    return prisma.$transaction(async (tx) => {
      // The row lock waits out any other refresh or install upsert; the read
      // after it sees what that holder committed.
      await tx.$executeRaw`SELECT 1 FROM "linear_app_installs" WHERE "organization_id" = ${organizationId} AND "client_id" = ${clientId} FOR UPDATE`;
      const row = await tx.linearAppInstall.findUnique({
        where: { organizationId_clientId: { organizationId, clientId } },
        select: ROW_SELECT,
      });
      return fn({
        row,
        saveRefreshed: async (tokens) => {
          await tx.linearAppInstall.updateMany({
            where: { organizationId, clientId, disabledAt: null },
            data: { ...tokens },
          });
        },
        disable: async (reason, at) => {
          await tx.linearAppInstall.updateMany({
            where: { organizationId, clientId, disabledAt: null },
            data: disabledData(reason, at),
          });
          await dropQueuedBotTriggerEventsInTx(tx, {
            source: 'linear',
            realm: organizationId,
            reason: 'uninstalled',
          });
        },
      });
    }, REFRESH_TRANSACTION);
  },
};
