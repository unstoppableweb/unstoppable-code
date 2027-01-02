import {
  type JSX,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  CloseMediumIcon,
  MinusIcon,
  PhoneDynamicIslandIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  MobileAppQrPromo,
  type MobileAppQrLink,
} from '@canopy/ui-shared/components/MobileAppQrPromo';
import type { MobileAppStore } from '@canopy/ui-shared/components/StoreBadgeLink';
import { brand, brandText, getBrandMobileAppShortLink } from '@/lib/brand';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { useMobileAppPromo } from '@/hooks/useMobileAppPromo';
import { useQrMatrix, useStoreQrCodes } from '@/hooks/useStoreQrCodes';
import {
  SidebarFooterBanner,
  SidebarFooterBannerIcon,
} from './SidebarFooterBanner';

const BRAND_LOGO_DATA_URI = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(brand.assets.logoSvg)}`;

function QrCenterMark(): JSX.Element {
  const maskId = `qr-center-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return (
    <>
      <mask id={maskId} style={{ maskType: 'alpha' }}>
        <image href={BRAND_LOGO_DATA_URI} width={24} height={24} />
      </mask>
      <rect
        width={24}
        height={24}
        fill="currentColor"
        mask={`url(#${maskId})`}
      />
    </>
  );
}

export function MobileAppPrompt(): JSX.Element | null {
  const { links, showPromotional, dismiss } = useMobileAppPromo();
  const [qrRequested, setQrRequested] = useState(false);
  const shortLink = getBrandMobileAppShortLink();
  const anyStoreQr = useQrMatrix(shortLink);
  const qrCodes = useStoreQrCodes(
    links,
    qrRequested && anyStoreQr === undefined,
  );
  const qrLinks = useMemo<readonly MobileAppQrLink[]>(
    () => links.map((link) => ({ ...link, qrSrc: qrCodes[link.store] })),
    [links, qrCodes],
  );

  const [expanded, setExpanded] = useState(false);
  const expand = useCallback((): void => {
    setExpanded(true);
    setQrRequested(true);
  }, []);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const collapse = useCallback((): void => {
    setExpanded(false);
    requestAnimationFrame((): void => {
      containerRef.current
        ?.querySelector<HTMLElement>('[data-banner-primary]')
        ?.focus({ preventScroll: true });
    });
  }, []);

  const show = showPromotional && links.length > 0;
  useEffect((): void => {
    if (!show) {
      setExpanded(false);
    }
  }, [show]);

  useEffect(() => {
    if (!expanded) {
      return;
    }
    const container = containerRef.current;
    (
      container?.querySelector<HTMLElement>(
        '[data-testid="mobile-app-prompt-qr"] button',
      ) ??
      container?.querySelector<HTMLElement>(
        '[data-testid="mobile-app-prompt-minimize"]',
      )
    )?.focus({ preventScroll: true });
    const onOutsideClick = (event: MouseEvent): void => {
      if (
        event.target instanceof Node &&
        container?.contains(event.target) !== true
      ) {
        setExpanded(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        event.key === 'Escape' &&
        event.target instanceof Node &&
        container?.contains(event.target) === true
      ) {
        event.stopPropagation();
        collapse();
      }
    };
    document.addEventListener('click', onOutsideClick, true);
    document.addEventListener('keydown', onKeyDown, true);
    return (): void => {
      document.removeEventListener('click', onOutsideClick, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [expanded, collapse]);

  useCurrentUiStateReporter(
    'mobileAppCtaBanner.pill',
    show ? { open: true, popoverOpen: expanded } : null,
  );

  if (!show) {
    return null;
  }

  const openStore = (_store: MobileAppStore, url: string): void => {
    void window.api.browser.openExternal({ url });
  };

  return (
    <div ref={containerRef}>
      <SidebarFooterBanner
        testId="mobile-app-prompt"
        surface="status"
        ariaLabel={`Get ${brandText.appName} on your phone`}
        onClick={expand}
        trailingAction={{
          ariaLabel: `Dismiss the ${brandText.appName} mobile app reminder`,
          title: 'Dismiss',
          icon: <CloseMediumIcon size={16} aria-hidden="true" />,
          onClick: dismiss,
          testId: 'mobile-app-prompt-dismiss',
        }}
        expansion={{
          expanded,
          collapseAction: {
            ariaLabel: 'Minimize',
            icon: <MinusIcon size={16} aria-hidden="true" />,
            onClick: collapse,
            testId: 'mobile-app-prompt-minimize',
          },
          content: (
            <MobileAppQrPromo
              brandDisplayName={brandText.appName}
              links={qrLinks}
              activation={{ kind: 'callback', onActivate: openStore }}
              heading={'Scan to\nget the app'}
              wideHeading={'Scan to get\nthe mobile app'}
              density="compact"
              anyStoreQr={anyStoreQr}
              qrCenter={<QrCenterMark />}
              data-testid="mobile-app-prompt-qr"
            />
          ),
        }}
      >
        <SidebarFooterBannerIcon>
          <PhoneDynamicIslandIcon size={16} aria-hidden="true" />
        </SidebarFooterBannerIcon>
        <span className="min-w-0 flex-1 truncate-fade">Get the mobile app</span>
      </SidebarFooterBanner>
    </div>
  );
}
