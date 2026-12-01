// Whether a web core connection's owner still stands (CAN-5989): its browser
// session unexpired, or its desktop key unrevoked, unexpired, unscoped and its
// account active. Kept apart from connections.ts so the push stream can ask
// without loading the session and auth stack.

import 'server-only';
import { parseApiKeyScopes } from '@/lib/api-keys';
import { prisma } from '@/lib/prisma';

/** A desktop key still able to hold a connection: unexpired and unscoped. */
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

/** Whether a connection's owner still stands; the push stream asks each flush. */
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

/**
 * The user a desktop key still lets in, read fresh: null once the key is
 * revoked, expired, narrowed or its account stops being active.
 */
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
