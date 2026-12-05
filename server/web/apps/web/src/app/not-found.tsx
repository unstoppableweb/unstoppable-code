import type { JSX } from 'react';
import { Surface } from '@canopy/ui-shared/primitives/Surface';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { buildBrandColorScopeThemeCss } from '@canopy/protocol/brand';
import { NotFoundPage } from '@/components/landing/not-found-page';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { resolveMarketingChromeFlags } from '@/lib/marketing-chrome-flags';
import { hasMarketingSurface } from '@/lib/marketing-surface';

/**
 * The page for an address with nothing at it. A brand with a public site
 * gets the landing's own page under the logo alone, with no footer (Daniil,
 * 2026-12-03); every other brand keeps the plain notice.
 */
export default async function NotFound(): Promise<JSX.Element> {
  const brand = await getBrandForCurrentRequest();
  if (!hasMarketingSurface(brand)) {
    return (
      <Surface as="main" variant="centered-page" padding="page-inline">
        <div className="flex flex-col text-center gap-2">
          <Heading level={1} variant="page">
            Not found
          </Heading>
          <p className="text-s fg-secondary">
            The requested page could not be found.
          </p>
        </div>
      </Surface>
    );
  }
  // Resolved inside the marketing gate, as the auth layout does: the plain
  // notice needs no session read.
  const { autoActivateSignups, pendingSession } =
    await resolveMarketingChromeFlags();
  return (
    // The landing pages are designed in dark only, and the root theme forces
    // that by address (`isDarkOnlyMarketingPath`). Any address can end here,
    // so this page carries its own dark scope instead, with the brand's dark
    // theme for it: a scope alone takes the shared built-in theme.
    <div data-color-scope="dark">
      <style
        dangerouslySetInnerHTML={{
          __html: buildBrandColorScopeThemeCss(brand.theme.default, 'dark'),
        }}
      />
      <UnstoppableMarketingShell
        autoActivateSignups={autoActivateSignups}
        chrome="auth"
        pendingSession={pendingSession}
        surface="depth"
      >
        <NotFoundPage />
      </UnstoppableMarketingShell>
    </div>
  );
}
