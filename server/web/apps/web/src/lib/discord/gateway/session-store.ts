import 'server-only';
import { z } from 'zod';

export interface DiscordGatewayState {
  readonly sessionId: string;
  readonly resumeUrl: string;
  readonly sequence: number | null;
}

export type DiscordGatewayLease =
  | { readonly acquired: true; readonly state: DiscordGatewayState | null }
  | { readonly acquired: false };

export interface DiscordGatewaySessionStore {
  acquire(holder: string, leaseMs: number): Promise<DiscordGatewayLease>;
  renew(holder: string, leaseMs: number): Promise<boolean>;
  save(holder: string, state: DiscordGatewayState | null): Promise<boolean>;
  release(holder: string): Promise<void>;
}

const LeaseRowsSchema = z.array(
  z.object({
    session_id: z.string().nullable(),
    resume_gateway_url: z.string().nullable(),
    sequence: z.number().nullable(),
  }),
);

async function loadPrisma(): Promise<typeof import('@/lib/prisma').prisma> {
  const { prisma } = await import('@/lib/prisma');
  return prisma;
}

export function createPrismaDiscordGatewaySessionStore(
  applicationId: string,
  shardId = 0,
): DiscordGatewaySessionStore {
  return {
    acquire: async (holder, leaseMs) => {
      const prisma = await loadPrisma();
      const { Prisma } = await import('../../../../generated/client');
      await prisma.discordGatewaySession.createMany({
        data: [{ applicationId, shardId }],
        skipDuplicates: true,
      });
      const rows = LeaseRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
          UPDATE "discord_gateway_sessions"
             SET "lease_holder" = ${holder},
                 "lease_expires_at" = now() + (${leaseMs}::int * interval '1 millisecond'),
                 "updated_at" = now()
           WHERE "application_id" = ${applicationId}
             AND "shard_id" = ${shardId}
             AND ("lease_holder" IS NULL
                  OR "lease_holder" = ${holder}
                  OR "lease_expires_at" IS NULL
                  OR "lease_expires_at" <= now())
          RETURNING "session_id", "resume_gateway_url", "sequence"
        `),
      );
      const row = rows[0];
      if (row === undefined) return { acquired: false };
      return {
        acquired: true,
        state:
          row.session_id === null || row.resume_gateway_url === null
            ? null
            : {
                sessionId: row.session_id,
                resumeUrl: row.resume_gateway_url,
                sequence: row.sequence,
              },
      };
    },
    renew: async (holder, leaseMs) => {
      const prisma = await loadPrisma();
      const { Prisma } = await import('../../../../generated/client');
      const count = await prisma.$executeRaw(Prisma.sql`
        UPDATE "discord_gateway_sessions"
           SET "lease_expires_at" = now() + (${leaseMs}::int * interval '1 millisecond'),
               "updated_at" = now()
         WHERE "application_id" = ${applicationId}
           AND "shard_id" = ${shardId}
           AND "lease_holder" = ${holder}
      `);
      return count === 1;
    },
    save: async (holder, state) => {
      const prisma = await loadPrisma();
      const { count } = await prisma.discordGatewaySession.updateMany({
        where: { applicationId, shardId, leaseHolder: holder },
        data:
          state === null
            ? { sessionId: null, resumeGatewayUrl: null, sequence: null }
            : {
                sessionId: state.sessionId,
                resumeGatewayUrl: state.resumeUrl,
                sequence: state.sequence,
              },
      });
      return count === 1;
    },
    release: async (holder) => {
      const prisma = await loadPrisma();
      await prisma.discordGatewaySession.updateMany({
        where: { applicationId, shardId, leaseHolder: holder },
        data: { leaseHolder: null, leaseExpiresAt: null },
      });
    },
  };
}
