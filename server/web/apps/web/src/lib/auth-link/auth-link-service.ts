import { hashApiKey } from '@/lib/api-keys';
import { prisma } from '@/lib/prisma';
import { generateSingleUseCode } from '@/lib/single-use-code';

/**
 * Short TTL for an auth-link code. Long enough to survive the desktop→browser
 * hand-off (mint, `shell.openExternal`, browser cold start, redirect) but short
 * enough that a leaked code is useless within a couple of minutes.
 */
export const AUTH_LINK_CODE_TTL_MS = 2 * 60 * 1000;

/** Result of consuming a code: the owning user and where to send the browser. */
export interface ConsumedAuthLink {
  userId: number;
  redirectPath: string;
}

/**
 * Mint a single-use, short-TTL auth-link code bound to `userId` and carrying the
 * (already sanitized) `redirectPath`. Returns the raw code exactly once; only
 * its hash is stored. Opportunistically reaps expired rows so the table cannot
 * grow without bound — a reaper failure must never block a mint.
 */
export async function createAuthLinkCode(
  userId: number,
  redirectPath: string,
): Promise<string> {
  const code = generateSingleUseCode();
  const now = Date.now();

  try {
    await prisma.authLinkCode.deleteMany({
      where: { expiresAt: { lt: new Date(now) } },
    });
  } catch {
    // Best-effort cleanup only; continue minting.
  }

  await prisma.authLinkCode.create({
    data: {
      codeHash: hashApiKey(code),
      redirectPath,
      expiresAt: new Date(now + AUTH_LINK_CODE_TTL_MS),
      userId,
    },
  });

  return code;
}

/**
 * Atomically consume an auth-link code. Returns `{ userId, redirectPath }` on
 * success, or `null` when the code is missing, already consumed, or expired.
 * Single-use is enforced by the conditional `updateMany` (`consumedAt: null`,
 * `expiresAt > now`): only the caller that flips `count === 1` wins, so a
 * replay or a concurrent second redemption fails closed.
 */
export async function consumeAuthLinkCode(
  rawCode: string,
): Promise<ConsumedAuthLink | null> {
  const trimmed = rawCode.trim();
  if (!trimmed) {
    return null;
  }
  const codeHash = hashApiKey(trimmed);
  const now = new Date();
  const consumed = await prisma.authLinkCode.updateMany({
    where: {
      codeHash,
      consumedAt: null,
      expiresAt: { gt: now },
    },
    data: { consumedAt: now },
  });
  if (consumed.count !== 1) {
    return null;
  }
  const row = await prisma.authLinkCode.findUnique({
    where: { codeHash },
    select: { userId: true, redirectPath: true },
  });
  return row ? { userId: row.userId, redirectPath: row.redirectPath } : null;
}
