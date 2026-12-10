// ---------------------------------------------------------------------------
// Linked people's Slack interest profiles (CAN-9803), in
// `channel_interest_profiles`: the derived terms each person's computer says
// they work on, stored by `core.slack.interestProfile.put` and read by the
// events endpoint's topic prefilter.
//
// - One row per account, the terms an envelope-encrypted JSON list whose
//   additional data binds it to the channel and the account, so a row's
//   ciphertext can't be replayed under another account.
// - A row counts until `expires_at`, three days after the last put; the
//   Slack event sweep deletes it after that. An empty put deletes it at once.
// - Only an account with an active Slack link stores a profile.
// - The prefilter reads the unexpired profiles of the people linked through
//   the install itself: one read of their versions, on the links' channel
//   and realm index, then the rows that changed since this process last
//   decrypted them. Terms are never logged.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import { Prisma } from '../../../generated/client';
import {
  SLACK_INTEREST_PROFILE_TTL_MS,
  SlackInterestTermSchema,
  type SlackInterestTerm,
} from '@canopy/protocol/canopy-core';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';
import {
  prepareInterestTerms,
  type PreparedInterestTerm,
} from '@/lib/messaging-channels/core/interest-match';
import { loggerFor } from '@/lib/logger';
import {
  SLACK_CHANNEL,
  slackLinkIdentity,
  slackLinkIdentityParts,
  slackRealm,
} from './channel-tables/keys';

/** The most linked people one team's prefilter reads. */
export const SLACK_INTEREST_PROFILES_PER_TEAM_MAX = 500;

const StoredTermsSchema = z.array(SlackInterestTermSchema);

function termsAadOf(userId: number): string {
  return ['channel-interest-profile', SLACK_CHANNEL, String(userId)].join(
    AAD_FIELD_SEPARATOR,
  );
}

/** The terms a put stores: whole, deduplicated by text and kind. */
function storedTermsOf(
  terms: readonly SlackInterestTerm[],
): readonly SlackInterestTerm[] {
  const seen = new Set<string>();
  const kept: SlackInterestTerm[] = [];
  for (const term of terms) {
    const key = `${term.kind}\u0000${term.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push({ text: term.text, kind: term.kind });
  }
  return kept;
}

export type SlackInterestProfilePutOutcome =
  | {
      readonly kind: 'stored';
      readonly stored: number;
      readonly expiresAt: Date | null;
    }
  | { readonly kind: 'not_linked' };

/**
 * Replaces the account's profile with `terms`, or deletes it when there are
 * none. A nonempty profile needs an active Slack link.
 */
export async function putSlackInterestProfile(
  userId: number,
  terms: readonly SlackInterestTerm[],
  now: Date,
): Promise<SlackInterestProfilePutOutcome> {
  const { prisma } = await import('@/lib/prisma');
  const kept = storedTermsOf(terms);
  if (kept.length === 0) {
    await prisma.channelInterestProfile.deleteMany({
      where: { channel: SLACK_CHANNEL, userId },
    });
    return { kind: 'stored', stored: 0, expiresAt: null };
  }
  const link = await prisma.channelAccountLink.findFirst({
    where: { channel: SLACK_CHANNEL, userId, unlinkedAt: null },
    select: { id: true },
  });
  if (link === null) return { kind: 'not_linked' };
  const { envelope, keyVersion } = encryptSecret(
    JSON.stringify(kept),
    termsAadOf(userId),
  );
  const expiresAt = new Date(now.getTime() + SLACK_INTEREST_PROFILE_TTL_MS);
  const data = {
    termsEnc: envelope,
    keyVersion,
    termCount: kept.length,
    expiresAt,
  };
  await prisma.channelInterestProfile.upsert({
    where: { channel_userId: { channel: SLACK_CHANNEL, userId } },
    create: { channel: SLACK_CHANNEL, userId, ...data },
    update: data,
  });
  return { kind: 'stored', stored: kept.length, expiresAt };
}

/** One linked person's unexpired profile, ready to match. */
export interface SlackInterestProfileForMatch {
  /** Their Slack user id in the install's team. */
  readonly slackUserId: string;
  readonly terms: readonly PreparedInterestTerm[];
}

/** What a team's prefilter reads. */
export interface SlackInterestProfileReader {
  /**
   * The unexpired profiles of the people with an active link authorized
   * through the install (`teamId` and the app) in its own team, never `exceptSlackUserId`'s, at most
   * {@link SLACK_INTEREST_PROFILES_PER_TEAM_MAX}.
   */
  linkedProfiles(input: {
    readonly teamId: string;
    readonly appId: string;
    readonly exceptSlackUserId: string;
  }): Promise<readonly SlackInterestProfileForMatch[]>;
}

const VersionRowsSchema = z.array(
  z.object({
    externalUserId: z.string(),
    userId: z.number().int(),
    updatedAt: z.date(),
  }),
);

const log = loggerFor('slack/interest-profiles');

/** The most decrypted profiles one process keeps. */
const SLACK_INTEREST_PROFILE_CACHE_MAX = 2_000;

/**
 * The most decrypted terms one process keeps, across profiles: one team at
 * the read cap (500 full profiles of 300) fits, so its posts never thrash,
 * and the whole cache stays within a few tens of MB.
 */
const SLACK_INTEREST_PROFILE_CACHE_TERMS_MAX = 160_000;

/** Terms held in `decrypted`, kept in step with it. */
let decryptedTerms = 0;

/**
 * Decrypted profiles by account, while their row is unchanged; null for a
 * row that can't be read, so it isn't decrypted again on every post. In
 * read order, least recent first, and bounded.
 */
const decrypted = new Map<
  number,
  {
    readonly updatedAt: number;
    readonly terms: readonly PreparedInterestTerm[] | null;
  }
>();

function decryptTerms(
  userId: number,
  termsEnc: string,
  keyVersion: string,
): readonly PreparedInterestTerm[] | null {
  try {
    const parsed = StoredTermsSchema.safeParse(
      JSON.parse(decryptSecret(termsEnc, keyVersion, termsAadOf(userId))),
    );
    return parsed.success ? prepareInterestTerms(parsed.data) : null;
  } catch {
    return null;
  }
}

/**
 * How long a team read with no profile at all is trusted, so the posts of a
 * team nobody shares a profile in cost no query. A profile stored meanwhile
 * is matched once it runs out.
 */
const SLACK_INTEREST_EMPTY_TEAM_TTL_MS = 60_000;

/** The most teams with no profile one process remembers. */
const SLACK_INTEREST_EMPTY_TEAMS_MAX = 10_000;

/** Teams read with no profile, by app and team, until when; oldest first. */
const emptyTeams = new Map<string, number>();

export const CHANNEL_SLACK_INTEREST_PROFILE_READER: SlackInterestProfileReader =
  {
    linkedProfiles: async ({ teamId, appId, exceptSlackUserId }) => {
      const teamKey = `${appId}\u0000${teamId}`;
      const emptyUntil = emptyTeams.get(teamKey);
      if (emptyUntil !== undefined && emptyUntil > Date.now()) return [];
      emptyTeams.delete(teamKey);
      const { prisma } = await import('@/lib/prisma');
      const rows = VersionRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
          SELECT l."external_user_id" AS "externalUserId",
                 p."user_id" AS "userId",
                 p."updated_at" AS "updatedAt"
            FROM "channel_account_links" l
            JOIN "channel_interest_profiles" p
              ON p."user_id" = l."user_id"
             AND p."channel" = l."channel"
           WHERE l."channel" = ${SLACK_CHANNEL}
             AND l."realm" = ${slackRealm(teamId, appId)}
             AND starts_with(l."external_user_id", ${`${teamId}:`})
             AND l."unlinked_at" IS NULL
             AND p."expires_at" > now()
           ORDER BY p."updated_at" DESC, l."id"
           LIMIT ${SLACK_INTEREST_PROFILES_PER_TEAM_MAX}
        `),
      );
      // The sender is left out here, not in the read, so an empty read means
      // the team has no profile at all.
      if (rows.length === 0) {
        emptyTeams.set(teamKey, Date.now() + SLACK_INTEREST_EMPTY_TEAM_TTL_MS);
        for (const key of emptyTeams.keys()) {
          if (emptyTeams.size <= SLACK_INTEREST_EMPTY_TEAMS_MAX) break;
          emptyTeams.delete(key);
        }
        return [];
      }
      const senderIdentity = slackLinkIdentity(teamId, exceptSlackUserId);
      const stale = rows.filter(
        (row) =>
          decrypted.get(row.userId)?.updatedAt !== row.updatedAt.getTime(),
      );
      if (stale.length > 0) {
        const fetched = await prisma.channelInterestProfile.findMany({
          where: {
            channel: SLACK_CHANNEL,
            userId: { in: stale.map((row) => row.userId) },
          },
          select: {
            userId: true,
            termsEnc: true,
            keyVersion: true,
            updatedAt: true,
          },
        });
        for (const row of fetched) {
          const terms = decryptTerms(row.userId, row.termsEnc, row.keyVersion);
          decryptedTerms -= decrypted.get(row.userId)?.terms?.length ?? 0;
          decryptedTerms += terms?.length ?? 0;
          decrypted.set(row.userId, {
            updatedAt: row.updatedAt.getTime(),
            terms,
          });
        }
      }
      const profiles: SlackInterestProfileForMatch[] = [];
      for (const row of rows) {
        if (row.externalUserId === senderIdentity) continue;
        const identity = slackLinkIdentityParts(row.externalUserId);
        const terms = decrypted.get(row.userId)?.terms;
        if (identity === null || terms === undefined || terms === null)
          continue;
        profiles.push({ slackUserId: identity.slackUserId, terms });
      }
      // Counts only: the read stops at the cap, the most recently refreshed
      // profiles first, so those not refreshed for longest wait their turn.
      if (rows.length >= SLACK_INTEREST_PROFILES_PER_TEAM_MAX) {
        log.warn('slack.topic.profiles_capped', { profiles: rows.length });
      }
      // Least recently read first: the rows just read move to the end, and
      // the oldest go past the bound.
      for (const row of rows) {
        const entry = decrypted.get(row.userId);
        if (entry === undefined) continue;
        decrypted.delete(row.userId);
        decrypted.set(row.userId, entry);
      }
      // Bounded by profiles and by terms: a team of full profiles evicts by
      // size long before the profile count.
      for (const [userId, entry] of decrypted) {
        if (
          decrypted.size <= SLACK_INTEREST_PROFILE_CACHE_MAX &&
          decryptedTerms <= SLACK_INTEREST_PROFILE_CACHE_TERMS_MAX
        )
          break;
        decryptedTerms -= entry.terms?.length ?? 0;
        decrypted.delete(userId);
      }
      return profiles;
    },
  };

/** Deletes up to `batch` expired profiles; answers how many. */
export async function deleteExpiredSlackInterestProfiles(
  batch: number,
): Promise<number> {
  const { prisma } = await import('@/lib/prisma');
  return prisma.$executeRaw(Prisma.sql`
    DELETE FROM "channel_interest_profiles"
     WHERE "id" IN (
       SELECT "id" FROM "channel_interest_profiles"
        WHERE "channel" = ${SLACK_CHANNEL}
          AND "expires_at" <= now()
        ORDER BY "expires_at"
        LIMIT ${batch}
     )
  `);
}
