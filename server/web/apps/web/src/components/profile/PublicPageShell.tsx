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
  /** Marks the header nav link for the public section being rendered. */
  currentPage?: 'marketplace';
}

/**
 * Whether sign-ups self-activate, for the marketing header's primary action.
 *
 * Fails soft: this only decides between a "Download" and a "Request access"
 * label, and a public share link must not 500 because the flag client is down.
 * `false` is the safe side, since it never advertises a trial that an
 * invite-only deployment does not offer. Mirrors `resolveMarketingChromeFlags`.
 */
async function resolveAutoActivateSignups(): Promise<boolean> {
  try {
    return await isAutoActivateSignupsEnabled();
  } catch (error) {
    // Next control-flow signals (redirect/notFound/dynamic-usage bailouts) are
    // thrown by design for the framework to catch.
    unstable_rethrow(error);
    log.warn('Failed to resolve the auto-activate flag; offering no trial', {
      error,
    });
    return false;
  }
}

/**
 * Chrome for the public profile surfaces (profile page, published artifact
 * detail, skill/agent/plugin/pipeline/digest shares). The chrome follows the
 * brand, the same way `/download` and `/blog` choose theirs:
 *
 * - A brand with a marketing surface gets the marketing shell: the marketing
 *   header (with its Marketplace link) and footer, around a page body wrapped
 *   in the `.publicContent` scope that hands the body its own utility styles
 *   back on that surface.
 * - Every other brand gets the public `SiteHeader` + glyph backdrop +
 *   `SiteFooter`.
 *
 * Every viewer — anonymous, PENDING, INACTIVE, or ACTIVE — gets the same
 * chrome within a brand.
 *
 * There is deliberately no signed-in branch. `AppShell` is now the single
 * SIGNED-IN app chrome: a fixed-height frame that hosts the `/chat` workspace
 * rail beside its content and polls the viewer's cloud/desktop rows. Wrapping a
 * public share lander in it would drop the site footer, replace the marketing
 * header with a chat sidebar, and start cloud polling on a page anyone can
 * reach — none of which belongs on a public URL.
 *
 * The session is still read: it decides the header's pending-account CTA, and
 * `resolveViewerSession` is shared with the profile CTA so the chrome and the
 * body branch on one identical read. It never affects the page content or any
 * `notFound()`. A failed or absent read leaves the viewer anonymous.
 */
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
    // Only this branch reads the auto-activate flag; the other header has no
    // use for it.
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
