import 'server-only';
import { parseApiKeyScopes } from '@/lib/api-keys';
import { prisma } from '@/lib/prisma';

export interface DesktopKeyRow {
  readonly id: number;
  readonly userId: number;
  readonly source: string;
  readonly scope: string | null;
  readonly expiresAt: Date | null;
}

export function desktopKeyStands(key: DesktopKeyRow, now: Date): boolean {
  return (
    key.source === 'OAUTH_DESKTOP' &&
    parseApiKeyScopes(key.scope) === null &&
    (key.expiresAt === null || key.expiresAt > now)
  );
}

export async function webCoreConnectionOwnerStands(
  connectionId: number,
): Promise<boolean> {
  const live = await prisma.webCoreConnection.findUnique({
    where: { id: connectionId },
    select: {
      session: { select: { expiresAt: true } },
      userApiKey: {
        select: {
          id: true,
          userId: true,
          source: true,
          scope: true,
          expiresAt: true,
          user: { select: { status: true, isServiceAccount: true } },
        },
      },
    },
  });
  const now = new Date();
  if (live === null) return false;
  if (live.session !== null) return live.session.expiresAt > now;
  const key = live.userApiKey;
  return (
    key !== null &&
    desktopKeyStands(key, now) &&
    key.user.status === 'ACTIVE' &&
    !key.user.isServiceAccount
  );
}

export async function desktopKeyHolder(
  userApiKeyId: number,
): Promise<number | null> {
  const key = await prisma.userApiKey.findUnique({
    where: { id: userApiKeyId },
    select: {
      id: true,
      userId: true,
      source: true,
      scope: true,
      expiresAt: true,
      user: { select: { status: true, isServiceAccount: true } },
    },
  });
  return key !== null &&
    desktopKeyStands(key, new Date()) &&
    key.user.status === 'ACTIVE' &&
    !key.user.isServiceAccount
    ? key.userId
    : null;
}
