import { hashApiKey } from '@/lib/api-keys';
import { prisma } from '@/lib/prisma';
import { generateSingleUseCode } from '@/lib/single-use-code';

export const AUTH_LINK_CODE_TTL_MS = 2 * 60 * 1000;

export interface ConsumedAuthLink {
  userId: number;
  redirectPath: string;
}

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
  } catch {}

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
