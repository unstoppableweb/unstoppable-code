// ---------------------------------------------------------------------------
// Which Discord servers the bot is in (CAN-9007): `discord_guild_installs`.
//
// The gateway worker records a server when the bot joins it or Discord
// reports it available, and marks it removed when the bot is removed (an
// outage is not a removal). A signed `/ask` whose install owner is the server
// also records it. A server's messages are refused at ingress and before
// every dispatch unless it has a row that isn't removed, so removing the bot
// stops that server's messages, including ones already recorded. DMs belong
// to no server and are always allowed through this check.
// ---------------------------------------------------------------------------

import 'server-only';
import { DISCORD_DM_REALM } from '@/lib/messaging-channels/adapters/discord/text';

export interface DiscordGuildInstallStore {
  /** Whether messages from this realm may be taken now. */
  isInstalled(applicationId: string, realm: string): Promise<boolean>;
  markInstalled(
    applicationId: string,
    guildId: string,
    name: string | null,
    now: Date,
  ): Promise<void>;
  markRemoved(applicationId: string, guildId: string, now: Date): Promise<void>;
  /**
   * Records a server a signed `/ask` names as its install owner, only when
   * there is no row yet. It never clears a removal: the app's commands can
   * outlive the bot in a server, and only the gateway reports the bot back.
   * A commands-only install (no bot user in the server) is recorded too:
   * `/ask` answers there while its token lasts, and the next READY, which
   * doesn't list the server, closes it, after which `/ask` is refused there.
   */
  recordSeen(applicationId: string, guildId: string, now: Date): Promise<void>;
  /**
   * After a fresh gateway session: the servers READY lists are the ones the
   * bot is in, so every other recorded server is marked removed.
   */
  reconcile(
    applicationId: string,
    guildIds: readonly string[],
    now: Date,
  ): Promise<void>;
}

async function loadPrisma(): Promise<typeof import('@/lib/prisma').prisma> {
  const { prisma } = await import('@/lib/prisma');
  return prisma;
}

export const PRISMA_DISCORD_GUILD_INSTALL_STORE: DiscordGuildInstallStore = {
  isInstalled: async (applicationId, realm) => {
    if (realm === DISCORD_DM_REALM) return true;
    const prisma = await loadPrisma();
    const row = await prisma.discordGuildInstall.findUnique({
      where: { applicationId_guildId: { applicationId, guildId: realm } },
      select: { removedAt: true },
    });
    return row !== null && row.removedAt === null;
  },
  markInstalled: async (applicationId, guildId, name, now) => {
    const prisma = await loadPrisma();
    await prisma.discordGuildInstall.upsert({
      where: { applicationId_guildId: { applicationId, guildId } },
      create: {
        applicationId,
        guildId,
        guildName: name,
        installedAt: now,
      },
      update: {
        removedAt: null,
        installedAt: now,
        ...(name === null ? {} : { guildName: name }),
      },
    });
  },
  markRemoved: async (applicationId, guildId, now) => {
    const prisma = await loadPrisma();
    await prisma.discordGuildInstall.upsert({
      where: { applicationId_guildId: { applicationId, guildId } },
      create: { applicationId, guildId, installedAt: now, removedAt: now },
      update: { removedAt: now },
    });
  },
  recordSeen: async (applicationId, guildId, now) => {
    const prisma = await loadPrisma();
    await prisma.discordGuildInstall.createMany({
      data: [{ applicationId, guildId, installedAt: now }],
      skipDuplicates: true,
    });
  },
  reconcile: async (applicationId, guildIds, now) => {
    const prisma = await loadPrisma();
    await prisma.$transaction([
      prisma.discordGuildInstall.updateMany({
        where: {
          applicationId,
          removedAt: null,
          guildId: { notIn: [...guildIds] },
        },
        data: { removedAt: now },
      }),
      ...guildIds.map((guildId) =>
        prisma.discordGuildInstall.upsert({
          where: { applicationId_guildId: { applicationId, guildId } },
          create: { applicationId, guildId, installedAt: now },
          update: { removedAt: null },
        }),
      ),
    ]);
  },
};
