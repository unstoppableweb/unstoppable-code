import type { JSX, ReactNode } from 'react';
import type { Metadata } from 'next';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { getRequestOrigin } from '@/lib/request-origin';
import { buildBrandMetadata } from '@/lib/metadata';
import { resolveMarketingChromeFlags } from '@/lib/marketing-chrome-flags';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import { hasMarketingSurface } from '@/lib/marketing-surface';

/**
 * Server layout for the auth route group. The login page is a client component
 * (`useSearchParams`). Shared auth metadata lives here; each page owns its
 * canonical, and all auth siblings inherit noindex without a root canonical.
 */
export async function generateMetadata(): Promise<Metadata> {
  const [brand, origin] = await Promise.all([
    getBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  return buildBrandMetadata({
    brand,
    origin,
    title: 'Log in',
    index: false,
    description: `Log in to ${brand.web.title || brand.displayName}.`,
  });
}

export default async function AuthLayout({
  children,
}: {
  children: ReactNode;
}): Promise<JSX.Element> {
  // AN AUTH ROUTE IS NOT NECESSARILY AN ANONYMOUS ONE.
  //
  // This layout previously resolved the chrome from the anonymous context
  // unconditionally, on the premise that anyone on `/login` is by definition
  // not yet authenticated. That premise is false: the login page bounces a
  // signed-in visitor off `/login` only when `callbackURL` is ABSENT (the
  // bounce lived in `proxy.ts` until REG-2784 moved it into the page, so that
  // a browser guest — who holds a real session cookie the proxy cannot tell
  // apart — can still reach the sign-in form). So `/login?callbackURL=...`
  // renders for an authenticated viewer — and that is the desktop-pairing flow
  // (`/login?callbackURL=%2Fdesktop-auth%3F...`), whose callbackURL
  // preservation is itself part of this change, not a corner case.
  //
  // Resolving through the shared helper means a PENDING viewer here gets
  // "Request status" rather than a trial offer they cannot take.
  const brand = await getBrandForCurrentRequest();
  if (!hasMarketingSurface(brand)) {
    return <>{children}</>;
  }
  // Resolved INSIDE the marketing gate, not alongside the brand. This layout
  // serves every brand, and the default (non-marketing) one renders no chrome
  // at all -- resolving first would make a signed-in viewer pay a session read
  // and a service-account lookup for a result that is then discarded. The sibling marketing routes can resolve unconditionally
  // because they `requireMarketingBrandForCurrentRequest()`; this one cannot.
  const { autoActivateSignups, pendingSession } =
    await resolveMarketingChromeFlags();
  return (
    // The login screen's chrome (Daniil, 2026-12-02): the logo alone and no
    // footer, on bg-depth.
    <UnstoppableMarketingShell
      autoActivateSignups={autoActivateSignups}
      chrome="auth"
      pendingSession={pendingSession}
      surface="depth"
    >
      {children}
    </UnstoppableMarketingShell>
  );
}
