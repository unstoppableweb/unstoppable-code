import { Surface } from '@canopy/ui-shared/primitives/Surface';
import type { JSX, ReactNode } from 'react';
import { unstable_rethrow } from 'next/navigation';
import { SiteHeader } from '@/components/site-header';
import { SiteFooter } from '@/components/site-footer';
import { GlyphBackdrop } from '@/components/glyph-field';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import marketingStyles from '@/components/unstoppable-marketing-pages.module.css';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { isAutoActivateSignupsEnabled } from '@/lib/feature-flags/auto-activate-signups';
import { loggerFor } from '@/lib/logger';
import { hasMarketingSurface } from '@/lib/marketing-surface';
import { resolveViewerSession } from '@/lib/account/viewer-session';

const log = loggerFor('public-page-shell');

interface PublicPageShellProps {
  children: ReactNode;
  currentPage?: 'marketplace';
}

async function resolveAutoActivateSignups(): Promise<boolean> {
  try {
    return await isAutoActivateSignupsEnabled();
  } catch (error) {
    unstable_rethrow(error);
    log.warn('Failed to resolve the auto-activate flag; offering no trial', {
      error,
    });
    return false;
  }
}

export async function PublicPageShell({
  children,
  currentPage,
}: PublicPageShellProps): Promise<JSX.Element> {
  const session = await resolveViewerSession();
  const signedIn =
    session?.user.status === 'ACTIVE' && session.user.isAnonymous !== true;
  const pendingSession = session?.user.status === 'PENDING';
  const brand = await getBrandForCurrentRequest();

  if (hasMarketingSurface(brand)) {
    const autoActivateSignups = await resolveAutoActivateSignups();
    return (
      <UnstoppableMarketingShell
        autoActivateSignups={autoActivateSignups}
        currentPage={currentPage}
        pendingSession={pendingSession}
        signedIn={signedIn}
      >
        <div
          className={marketingStyles.publicContent}
          data-testid="public-page-content"
        >
          {children}
        </div>
      </UnstoppableMarketingShell>
    );
  }

  return (
    <Surface variant="page">
      <SiteHeader
        brand={brand}
        pendingSession={pendingSession}
        signedIn={signedIn}
        currentPage={currentPage}
      />
      <main className="relative flex-1">
        <GlyphBackdrop glow />
        {children}
      </main>
      <SiteFooter />
    </Surface>
  );
}
