import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { auth } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import {
  type DigestFlagSurface,
  isDigestsEnabled,
} from '@/lib/feature-flags/digests';

/**
 * Shared gate for the digest *pages* (account list/detail, org list/detail,
 * featured member detail). The API routes have `requireDigestsEnabled`; server
 * components cannot return a `Response`, so this is the page-shaped
 * equivalent: 404 while the flag is off, bounce to login/pending like the
 * account layout does, and hand back the numeric user id the read service keys
 * on.
 *
 * `surface` is REQUIRED, and every caller must pass the same key its
 * *navigation* evaluates. This previously hardcoded `digest-page`, a key no tab
 * strip and no API route ever evaluated, so navigation and destination could
 * bucket independently under a percentage rollout — `digest-list` on and
 * `digest-page` off renders a visible link that 404s, and the inverse leaves a
 * saved URL readable after the surface was turned off. Both are silent: nothing
 * errors, the feature is simply wrong in one direction or the other.
 *
 * Making the parameter required rather than defaulted is the point. A default
 * would let a new page inherit the mismatch by omission, which is exactly how
 * the original divergence went unnoticed; now adding a digest page forces an
 * explicit answer to "which flag does my entry point use?"
 */
export async function requireDigestPageViewer(
  surface: DigestFlagSurface,
): Promise<{ userId: number }> {
  if (!(await isDigestsEnabled(surface))) {
    notFound();
  }

  const session = await auth.api.getSession({ headers: await headers() });
  if (!session?.user?.email) {
    redirect('/login');
  }

  const user = await prisma.user.findUnique({
    where: { email: session.user.email },
    select: { id: true, status: true, isServiceAccount: true },
  });

  if (!user || user.isServiceAccount) {
    redirect('/login');
  }
  if (user.status === 'PENDING') {
    redirect('/pending');
  }
  if (user.status !== 'ACTIVE') {
    notFound();
  }

  return { userId: user.id };
}
