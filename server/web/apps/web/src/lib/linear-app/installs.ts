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

export interface LinearAppInstallRow {
  readonly appUserId: string;
  readonly accessTokenEnc: string | null;
  readonly refreshTokenEnc: string | null;
  readonly keyVersion: string | null;
  readonly tokenExpiresAt: Date | null;
  readonly scopes: readonly string[];
  readonly disabledAt: Date | null;
}

export interface LinearTokenPairRecord {
  readonly accessTokenEnc: string;
  readonly refreshTokenEnc: string;
  readonly keyVersion: string;
  readonly tokenExpiresAt: Date;
}

export interface LockedLinearAppInstall {
  readonly row: LinearAppInstallRow | null;
  saveRefreshed(tokens: LinearTokenPairRecord): Promise<void>;
  disable(reason: LinearInstallDisabledReason, at: Date): Promise<void>;
}

export interface LinearAppInstallStore {
  read(
    organizationId: string,
    clientId: string,
  ): Promise<LinearAppInstallRow | null>;
  upsert(record: {
    readonly organizationId: string;
    readonly clientId: string;
    readonly appUserId: string;
    readonly tokens: LinearTokenPairRecord;
    readonly scopes: readonly string[];
    readonly installedAt: Date;
  }): Promise<void>;
  disable(
    organizationId: string,
    clientId: string,
    reason: LinearInstallDisabledReason,
    at: Date,
  ): Promise<void>;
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
