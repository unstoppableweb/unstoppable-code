import 'server-only';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';
import { isTokenLifetime } from '@/lib/slack/token-refresh';

export type SlackBotInstallDisabledReason =
  | 'app_uninstalled'
  | 'tokens_revoked'
  | 'refresh_token_invalid';

export interface SlackBotInstallRow {
  readonly botUserId: string;
  readonly botTokenEnc: string | null;
  readonly refreshTokenEnc: string | null;
  readonly keyVersion: string | null;
  readonly tokenExpiresAt: Date | null;
  readonly scopes: readonly string[];
  readonly disabledAt: Date | null;
}

export interface SlackBotTokenPairRecord {
  readonly botTokenEnc: string;
  readonly refreshTokenEnc: string;
  readonly keyVersion: string;
  readonly tokenExpiresAt: Date;
}

export interface LockedSlackBotInstall {
  readonly row: SlackBotInstallRow | null;
  saveRefreshed(tokens: SlackBotTokenPairRecord): Promise<void>;
  disable(
    reason: SlackBotInstallDisabledReason,
    disabledAt: Date,
  ): Promise<void>;
}

export interface SlackBotInstallStore {
  read(teamId: string, appId: string): Promise<SlackBotInstallRow | null>;
  upsert(record: {
    readonly teamId: string;
    readonly appId: string;
    readonly teamName: string | null;
    readonly botUserId: string;
    readonly botTokenEnc: string;
    readonly refreshTokenEnc: string | null;
    readonly keyVersion: string;
    readonly tokenExpiresAt: Date | null;
    readonly scopes: readonly string[];
    readonly installedAt: Date;
  }): Promise<void>;
  disable(
    teamId: string,
    appId: string,
    reason: SlackBotInstallDisabledReason,
    disabledAt: Date,
  ): Promise<void>;
  withRefreshLock<T>(
    teamId: string,
    appId: string,
    fn: (locked: LockedSlackBotInstall) => Promise<T>,
  ): Promise<T>;
}

export interface SlackBotInstallInput {
  readonly teamId: string;
  readonly appId: string;
  readonly teamName: string | null;
  readonly botUserId: string;
  readonly botToken: string;
  readonly refreshToken: string | null;
  readonly expiresInSeconds: number | null;
  readonly scopes: readonly string[];
}

type TokenKind = 'bot' | 'refresh';

export const SLACK_ID_PATTERN = /^[A-Z0-9]{1,32}$/;

export function isSlackId(value: string): boolean {
  return SLACK_ID_PATTERN.test(value);
}

function aadOf(teamId: string, appId: string, kind: TokenKind): string {
  return ['slack-bot-install', teamId, appId, kind].join(AAD_FIELD_SEPARATOR);
}

export function encryptSlackBotTokenPair(
  teamId: string,
  appId: string,
  tokens: {
    readonly botToken: string;
    readonly refreshToken: string;
    readonly tokenExpiresAt: Date;
  },
): SlackBotTokenPairRecord {
  const bot = encryptSecret(tokens.botToken, aadOf(teamId, appId, 'bot'));
  const refresh = encryptSecret(
    tokens.refreshToken,
    aadOf(teamId, appId, 'refresh'),
  );
  if (bot.keyVersion !== refresh.keyVersion) {
    throw new Error('slack_token_key_changed');
  }
  return {
    botTokenEnc: bot.envelope,
    refreshTokenEnc: refresh.envelope,
    keyVersion: bot.keyVersion,
    tokenExpiresAt: tokens.tokenExpiresAt,
  };
}

function encryptStaticBotToken(
  teamId: string,
  appId: string,
  botToken: string,
): {
  botTokenEnc: string;
  refreshTokenEnc: null;
  keyVersion: string;
  tokenExpiresAt: null;
} {
  const { envelope, keyVersion } = encryptSecret(
    botToken,
    aadOf(teamId, appId, 'bot'),
  );
  return {
    botTokenEnc: envelope,
    refreshTokenEnc: null,
    keyVersion,
    tokenExpiresAt: null,
  };
}

export function decryptSlackBotToken(
  teamId: string,
  appId: string,
  kind: TokenKind,
  envelope: string,
  keyVersion: string,
): string {
  return decryptSecret(envelope, keyVersion, aadOf(teamId, appId, kind));
}

export async function saveSlackBotInstall(
  store: SlackBotInstallStore,
  install: SlackBotInstallInput,
): Promise<void> {
  const { teamId, appId, botUserId, botToken, refreshToken, expiresInSeconds } =
    install;
  const rotation =
    refreshToken === null && expiresInSeconds === null
      ? null
      : refreshToken !== null &&
          refreshToken.length > 0 &&
          expiresInSeconds !== null &&
          isTokenLifetime(expiresInSeconds)
        ? { refreshToken, expiresInSeconds }
        : undefined;
  if (
    !isSlackId(teamId) ||
    !isSlackId(appId) ||
    !isSlackId(botUserId) ||
    botToken.length === 0 ||
    rotation === undefined
  ) {
    throw new Error('invalid_slack_install');
  }
  const installedAt = new Date();
  const tokens =
    rotation === null
      ? encryptStaticBotToken(teamId, appId, botToken)
      : encryptSlackBotTokenPair(teamId, appId, {
          botToken,
          refreshToken: rotation.refreshToken,
          tokenExpiresAt: new Date(
            installedAt.getTime() + rotation.expiresInSeconds * 1000,
          ),
        });
  await store.upsert({
    teamId,
    appId,
    teamName: install.teamName,
    botUserId,
    ...tokens,
    scopes: install.scopes,
    installedAt,
  });
}

export async function saveSlackInstallTeamNameIfMissing(
  teamId: string,
  appId: string,
  teamName: string,
): Promise<void> {
  const { prisma } = await import('@/lib/prisma');
  await prisma.slackBotInstall.updateMany({
    where: { teamId, appId, teamName: null },
    data: { teamName },
  });
}

export async function disableSlackBotInstall(
  store: SlackBotInstallStore,
  target: {
    readonly teamId: string;
    readonly appId: string;
    readonly reason: SlackBotInstallDisabledReason;
  },
): Promise<void> {
  await store.disable(target.teamId, target.appId, target.reason, new Date());
}

const ROW_SELECT = {
  botUserId: true,
  botTokenEnc: true,
  refreshTokenEnc: true,
  keyVersion: true,
  tokenExpiresAt: true,
  scopes: true,
  disabledAt: true,
} as const;

function disabledData(
  reason: SlackBotInstallDisabledReason,
  disabledAt: Date,
): {
  botTokenEnc: null;
  refreshTokenEnc: null;
  keyVersion: null;
  tokenExpiresAt: null;
  disabledAt: Date;
  disabledReason: SlackBotInstallDisabledReason;
} {
  return {
    botTokenEnc: null,
    refreshTokenEnc: null,
    keyVersion: null,
    tokenExpiresAt: null,
    disabledAt,
    disabledReason: reason,
  };
}

const REFRESH_TRANSACTION = { maxWait: 5_000, timeout: 30_000 } as const;

export const PRISMA_SLACK_BOT_INSTALL_STORE: SlackBotInstallStore = {
  read: async (teamId, appId) => {
    const { prisma } = await import('@/lib/prisma');
    return prisma.slackBotInstall.findUnique({
      where: { teamId_appId: { teamId, appId } },
      select: ROW_SELECT,
    });
  },
  upsert: async (record) => {
    const { prisma } = await import('@/lib/prisma');
    const teamName =
      record.teamName === null ? {} : { teamName: record.teamName };
    const token = {
      botUserId: record.botUserId,
      botTokenEnc: record.botTokenEnc,
      refreshTokenEnc: record.refreshTokenEnc,
      keyVersion: record.keyVersion,
      tokenExpiresAt: record.tokenExpiresAt,
      scopes: [...record.scopes],
      installedAt: record.installedAt,
    };
    await prisma.slackBotInstall.upsert({
      where: {
        teamId_appId: { teamId: record.teamId, appId: record.appId },
      },
      create: {
        teamId: record.teamId,
        appId: record.appId,
        ...teamName,
        ...token,
      },
      update: { ...teamName, ...token, disabledAt: null, disabledReason: null },
    });
  },
  disable: async (teamId, appId, reason, disabledAt) => {
    const { prisma } = await import('@/lib/prisma');
    await prisma.slackBotInstall.updateMany({
      where: { teamId, appId, disabledAt: null },
      data: disabledData(reason, disabledAt),
    });
  },
  withRefreshLock: async (teamId, appId, fn) => {
    const { prisma } = await import('@/lib/prisma');
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM "slack_bot_installs" WHERE "team_id" = ${teamId} AND "app_id" = ${appId} FOR UPDATE`;
      const row = await tx.slackBotInstall.findUnique({
        where: { teamId_appId: { teamId, appId } },
        select: ROW_SELECT,
      });
      return fn({
        row,
        saveRefreshed: async (tokens) => {
          await tx.slackBotInstall.updateMany({
            where: { teamId, appId, disabledAt: null },
            data: { ...tokens },
          });
        },
        disable: async (reason, disabledAt) => {
          await tx.slackBotInstall.updateMany({
            where: { teamId, appId, disabledAt: null },
            data: disabledData(reason, disabledAt),
          });
        },
      });
    }, REFRESH_TRANSACTION);
  },
};
