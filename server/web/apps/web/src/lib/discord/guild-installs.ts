import 'server-only';
import { DISCORD_DM_REALM } from '@/lib/messaging-channels/adapters/discord/text';

export interface DiscordGuildInstallStore {
  isInstalled(applicationId: string, realm: string): Promise<boolean>;
  markInstalled(
    applicationId: string,
    guildId: string,
    name: string | null,
    now: Date,
  ): Promise<void>;
  markRemoved(applicationId: string, guildId: string, now: Date): Promise<void>;
  recordSeen(applicationId: string, guildId: string, now: Date): Promise<void>;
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
