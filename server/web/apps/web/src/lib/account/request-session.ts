import 'server-only';

import { headers } from 'next/headers';
import { cache } from 'react';
import { auth } from '@/lib/auth';

export type RequestSession = Awaited<ReturnType<typeof auth.api.getSession>>;

export const getRequestSession: () => Promise<RequestSession> = cache(
  async (): Promise<RequestSession> =>
    auth.api.getSession({ headers: await headers() }),
);
