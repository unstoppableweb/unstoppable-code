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
  // The pending page is authoritative about its own access: even though the
  // protected layout already gates routing, we intentionally re-read the
  // session live (disableCookieCache) and re-check status here so a
  // just-activated user can never be shown the pending screen from a stale
  // cookie-cached session.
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
    // Honor the callbackURL the visitor was parked here with, so work started
    // before activation (e.g. a share install resumed after sign-up) finishes
    // instead of being dropped at /chat. The rule is shared with the protected
    // layout — which runs first and so normally wins — precisely because this
    // branch being hard to reach is what would let the two drift apart.
    const raw = (await searchParams)?.[CALLBACK_URL_PARAM];
    redirect(resolveActivatedPendingTarget(raw));
  }

  const signUpClosed = isSignUpClosed();
  // Under closed sign-up with no marketing site, `/` only routes a pending
  // account back here, so the home link would go nowhere (CAN-8123).
  return (
    <PendingView
      signUpClosed={signUpClosed}
      showHomeLink={!signUpClosed || isMarketingSiteEnabled()}
    />
  );
}
