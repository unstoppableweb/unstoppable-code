import { cache } from 'react';
import { headers } from 'next/headers';
import { unstable_rethrow } from 'next/navigation';
import { auth } from '@/lib/auth';
import { excludeServiceAccountSession } from '@/lib/account/auth-gate-service';
import { loggerFor } from '@/lib/logger';

const log = loggerFor('viewer-session');

export type ViewerSession = Awaited<ReturnType<typeof auth.api.getSession>>;

export async function readViewerSession(
  requestHeaders: Headers,
): Promise<ViewerSession> {
  const cachedSession = await auth.api.getSession({ headers: requestHeaders });
  return excludeServiceAccountSession(
    cachedSession && cachedSession.user.status !== 'ACTIVE'
      ? await auth.api.getSession({
          headers: requestHeaders,
          query: { disableCookieCache: true },
        })
      : cachedSession,
  );
}

export const resolveViewerSession: () => Promise<ViewerSession> = cache(
  async (): Promise<ViewerSession> => {
    try {
      return await readViewerSession(await headers());
    } catch (error) {
      unstable_rethrow(error);
      log.warn(
        'Failed to resolve the viewer session; rendering as signed out',
        {
          error,
        },
      );
      return null;
    }
  },
);
