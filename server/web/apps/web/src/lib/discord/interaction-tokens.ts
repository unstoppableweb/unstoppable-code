// ---------------------------------------------------------------------------
// `/ask` interaction tokens (CAN-9007): `discord_interactions`.
//
// The endpoint keeps an interaction's token so the reply worker can fill in
// the "thinking" response. The token is a credential for that one response,
// so it is stored as an `encryptSecret` envelope bound to the application
// and interaction ids, and read only before `expires_at` (Discord's 15
// minutes, less a margin). After that the reply is an ordinary bot message
// and the row is deleted the next time a token is saved.
//
// The response can be filled in once, and Discord takes no nonce for it, so
// the post that fills it in first claims it: `filled_by` keeps a hash of that
// post's key. A retry of the same post finds its own claim and knows an
// earlier fill-in may have landed; every other post goes to the conversation.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';
import type { DiscordOriginalClaim } from '@/lib/messaging-channels/adapters/discord/egress';
import { DISCORD_INTERACTION_TOKEN_TTL_MS } from '@/lib/messaging-channels/adapters/discord/interactions';

function aadOf(applicationId: string, interactionId: string): string {
  return ['discord-interaction', applicationId, interactionId].join(
    AAD_FIELD_SEPARATOR,
  );
}

function claimOf(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export interface DiscordInteractionTokenStore {
  /** Saves the token; a repeated save for the same interaction is a no-op. */
  save(input: {
    readonly applicationId: string;
    readonly interactionId: string;
    readonly token: string;
    readonly receivedAt: Date;
  }): Promise<void>;
  /** The token while it is usable, else null. Never rejects. */
  read(
    applicationId: string,
    interactionId: string,
    now: Date,
  ): Promise<string | null>;
  /** Claims the response for one post key. Never rejects. */
  claim(
    applicationId: string,
    interactionId: string,
    key: string,
  ): Promise<DiscordOriginalClaim>;
}

async function loadPrisma(): Promise<typeof import('@/lib/prisma').prisma> {
  const { prisma } = await import('@/lib/prisma');
  return prisma;
}

export const PRISMA_DISCORD_INTERACTION_TOKEN_STORE: DiscordInteractionTokenStore =
  {
    save: async ({ applicationId, interactionId, token, receivedAt }) => {
      const prisma = await loadPrisma();
      const { envelope, keyVersion } = encryptSecret(
        token,
        aadOf(applicationId, interactionId),
      );
      await prisma.$transaction([
        prisma.discordInteraction.deleteMany({
          where: { expiresAt: { lte: receivedAt } },
        }),
        prisma.discordInteraction.createMany({
          data: [
            {
              applicationId,
              interactionId,
              tokenEnc: envelope,
              keyVersion,
              expiresAt: new Date(
                receivedAt.getTime() + DISCORD_INTERACTION_TOKEN_TTL_MS,
              ),
            },
          ],
          skipDuplicates: true,
        }),
      ]);
    },
    read: async (applicationId, interactionId, now) => {
      try {
        const prisma = await loadPrisma();
        const row = await prisma.discordInteraction.findUnique({
          where: {
            applicationId_interactionId: { applicationId, interactionId },
          },
          select: { tokenEnc: true, keyVersion: true, expiresAt: true },
        });
        if (row === null || row.expiresAt.getTime() <= now.getTime())
          return null;
        return decryptSecret(
          row.tokenEnc,
          row.keyVersion,
          aadOf(applicationId, interactionId),
        );
      } catch {
        return null;
      }
    },
    claim: async (applicationId, interactionId, key) => {
      try {
        const prisma = await loadPrisma();
        const filledBy = claimOf(key);
        const where = { applicationId, interactionId };
        const claimed = await prisma.discordInteraction.updateMany({
          where: { ...where, filledBy: null },
          data: { filledBy },
        });
        if (claimed.count > 0) return 'claimed';
        const row = await prisma.discordInteraction.findUnique({
          where: { applicationId_interactionId: where },
          select: { filledBy: true },
        });
        // A missing row (expired and deleted) reads as `taken`: the post
        // goes to the conversation.
        return row?.filledBy === filledBy ? 'mine' : 'taken';
      } catch {
        // The database failed: the egress reports a transient failure, so
        // the core retries the post.
        return 'error';
      }
    },
  };
