import type { JSX, ReactNode } from 'react';
import type { Metadata } from 'next';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { getRequestOrigin } from '@/lib/request-origin';
import { buildBrandMetadata } from '@/lib/metadata';
import { resolveMarketingChromeFlags } from '@/lib/marketing-chrome-flags';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import { hasMarketingSurface } from '@/lib/marketing-surface';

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
  const brand = await getBrandForCurrentRequest();
  if (!hasMarketingSurface(brand)) {
    return <>{children}</>;
  }
  const { autoActivateSignups, pendingSession } =
    await resolveMarketingChromeFlags();
  return (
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
