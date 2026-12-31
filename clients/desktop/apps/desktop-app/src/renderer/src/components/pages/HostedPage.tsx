import { useEffect, useRef, type JSX } from 'react';
import { DesktopHostedSettingsProvider } from '@/components/settings/hosted/DesktopSettingsHost';
import { HostedSettingsContent } from '@/components/settings/hosted/HostedSettingsContent';
import { useHostedSettingsClient } from '@/components/settings/hosted/hosted-settings-availability';
import { NAVIGATION_FALLBACK_PAGE } from '@/lib/navigation/page-availability';
import { useNavigationStore } from '@/stores/navigationStore';
import { PageTitlebar } from '../shared/PageTitlebar';

/**
 * The `hosted-page` page: a hosted page to read rather than a setting
 * (`isReadingSettingsRoute`), shown in the main window with the sidebar
 * beside it instead of in Settings (CAN-8439). An organization's Timeline,
 * Statistics and Digests, and your own Digests, open here from the scope
 * switcher, the command palette, Settings search and links in other pages.
 * It renders the same shared page Settings would, through its own host:
 * links to settings pages open Settings, and Back follows the app's history.
 */
export function HostedPage(): JSX.Element {
  const location = useNavigationStore((state) => state.hostedPageLocation);
  const client = useHostedSettingsClient();
  const scrollRef = useRef<HTMLElement>(null);
  const unavailable = location === null || client === null;
  // Nothing to show (hosted settings aren't openable in this window, or the
  // page was forgotten): leave for the fallback page rather than sit blank.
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
          // One session for the page's life: moving between its pages keeps
          // the store, as Settings does within one open.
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
