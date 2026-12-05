// ---------------------------------------------------------------------------
// The gateway worker's connection state (CAN-9007): `discord_gateway_sessions`.
//
// One row per application and shard. A lease (holder and expiry on the
// database clock) keeps one connection at a time, so two workers never hold
// the same Discord session. The holder alone writes the session id, the
// resume URL and the last sequence it finished handling; a restarted worker
// takes the lease and resumes from there.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';

export interface DiscordGatewayState {
  readonly sessionId: string;
  readonly resumeUrl: string;
  /** The last sequence handled, or null before the first event. */
  readonly sequence: number | null;
}

export type DiscordGatewayLease =
  | { readonly acquired: true; readonly state: DiscordGatewayState | null }
  | { readonly acquired: false };

export interface DiscordGatewaySessionStore {
  /** Takes the lease when it is free, expired or already this holder's. */
  acquire(holder: string, leaseMs: number): Promise<DiscordGatewayLease>;
  /** Extends this holder's lease; false when another holder took it. */
  renew(holder: string, leaseMs: number): Promise<boolean>;
  /** Saves the state while this holder has the lease; null clears it. */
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

/** The Prisma store for one application and shard. */
export function createPrismaDiscordGatewaySessionStore(
  applicationId: string,
  shardId = 0,
): DiscordGatewaySessionStore {
  return {
    acquire: async (holder, leaseMs) => {
      const prisma = await loadPrisma();
      const { Prisma } = await import('../../../../generated/client');
      // The row exists before the conditional update can take it.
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
