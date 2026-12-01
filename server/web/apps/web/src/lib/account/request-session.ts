import 'server-only';

import { headers } from 'next/headers';
import { cache } from 'react';
import { auth } from '@/lib/auth';

export type RequestSession = Awaited<ReturnType<typeof auth.api.getSession>>;

/**
 * The better-auth session for the current server request, read once.
 *
 * A protected render reads it from the route's layout, page, and access gate
 * (`/account` reads it in both its layout and its page; the plugins section in
 * its layout and every tab). Each read decodes the session cookie and may hit
 * the database, so they share one per request.
 *
 * Takes no arguments on purpose, as `resolveViewerSession` explains: a
 * zero-argument `cache()` always hits, while keying on the `Headers` instance
 * would depend on `headers()` returning one object to every caller. Unlike that
 * helper this one does not fail soft; protected routes fail hard, and `cache()`
 * replays the same rejection to every caller of the request.
 */
export const getRequestSession: () => Promise<RequestSession> = cache(
  async (): Promise<RequestSession> =>
    auth.api.getSession({ headers: await headers() }),
);
