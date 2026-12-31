import type { JSX } from 'react';
import { Surface } from '@canopy/ui-shared/primitives/Surface';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { buildBrandColorScopeThemeCss } from '@canopy/protocol/brand';
import { NotFoundPage } from '@/components/landing/not-found-page';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { resolveMarketingChromeFlags } from '@/lib/marketing-chrome-flags';
import { hasMarketingSurface } from '@/lib/marketing-surface';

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
  const { autoActivateSignups, pendingSession } =
    await resolveMarketingChromeFlags();
  return (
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
