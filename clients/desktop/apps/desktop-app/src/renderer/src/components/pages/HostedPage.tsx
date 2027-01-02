import { useEffect, useRef, type JSX } from 'react';
import { DesktopHostedSettingsProvider } from '@/components/settings/hosted/DesktopSettingsHost';
import { HostedSettingsContent } from '@/components/settings/hosted/HostedSettingsContent';
import { useHostedSettingsClient } from '@/components/settings/hosted/hosted-settings-availability';
import { NAVIGATION_FALLBACK_PAGE } from '@/lib/navigation/page-availability';
import { useNavigationStore } from '@/stores/navigationStore';
import { PageTitlebar } from '../shared/PageTitlebar';

export function HostedPage(): JSX.Element {
  const location = useNavigationStore((state) => state.hostedPageLocation);
  const client = useHostedSettingsClient();
  const scrollRef = useRef<HTMLElement>(null);
  const unavailable = location === null || client === null;
  useEffect(() => {
    if (unavailable)
      useNavigationStore.getState().navigate(NAVIGATION_FALLBACK_PAGE);
  }, [unavailable]);
  return (
    <section
      ref={scrollRef}
      className="page-scroll-gutter flex h-full flex-col overflow-auto"
      data-testid="page-hosted"
    >
      <PageTitlebar />
      {location === null || client === null ? null : (
        <DesktopHostedSettingsProvider
          client={client}
          surface="page"
          sessionKey={0}
          scrollElementRef={scrollRef}
        >
          <div className="flex min-h-0 flex-1 flex-col">
            <HostedSettingsContent location={location} />
          </div>
        </DesktopHostedSettingsProvider>
      )}
    </section>
  );
}
