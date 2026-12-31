import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { auth } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import {
  type DigestFlagSurface,
  isDigestsEnabled,
} from '@/lib/feature-flags/digests';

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
