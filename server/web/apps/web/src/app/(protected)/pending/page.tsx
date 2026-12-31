import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { auth } from '@/lib/auth';
import { isSignUpClosed } from '@/lib/auth/sign-up-policy';
import { isMarketingSiteEnabled } from '@/lib/marketing-site';
import {
  CALLBACK_URL_PARAM,
  resolveActivatedPendingTarget,
} from '@/lib/callback-url';
import { PendingView } from './pending-view';

export default async function PendingPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
} = {}) {
  const session = await auth.api.getSession({
    headers: await headers(),
    query: { disableCookieCache: true },
  });

  if (!session) {
    redirect('/login');
  }

  if (session.user.status === 'INACTIVE') {
    redirect('/login');
  }

  if (session.user.status === 'ACTIVE') {
    const raw = (await searchParams)?.[CALLBACK_URL_PARAM];
    redirect(resolveActivatedPendingTarget(raw));
  }

  const signUpClosed = isSignUpClosed();
  return (
    <PendingView
      signUpClosed={signUpClosed}
      showHomeLink={!signUpClosed || isMarketingSiteEnabled()}
    />
  );
}
