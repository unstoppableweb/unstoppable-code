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

/**
 * Sidebar footer banner promoting the brand's mobile apps.
 *
 * Shown once: it appears for a signed-in, non-guest account that has not
 * activated mobile, and closing it hides it for good (see `dismiss` in
 * `useMobileAppPromo`). Clicking it turns the banner in place into a card with
 * the QR code on the left and the copy beside it; its minimize button, a click
 * outside the card or Escape turns it back.
 *
 * Loaded lazily by `SidebarAccountMenu`: the hook pulls in the store-badge
 * artwork and this component the `qrcode` encoder, both kept off the startup
 * path.
 */
const BRAND_LOGO_DATA_URI = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(brand.assets.logoSvg)}`;

/**
 * The brand logo in the styled code's cleared centre (a 24-unit box), drawn
 * in the code's own `currentColor`: the logo's alpha masks a filled square,
 * so the mark follows light and dark mode with the dots instead of keeping
 * the artwork's fixed colour.
 */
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
  // Latched: QR generation starts on the first expand and the codes stay
  // cached, so re-expanding never flashes an empty tile.
  const [qrRequested, setQrRequested] = useState(false);
  // One code for both phones: the brand's `/app` short link picks the store
  // by device. It is encoded when the prompt mounts (one short local encode),
  // so the card never opens on an empty tile. The per-store codes
  // and the toggle are only the fallback when the brand has no short link or
  // its code failed to encode.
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

  // Back to the small banner, with focus on its button (the card's controls
  // turn inert as it folds).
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
  // This component stays mounted (returning null) when `show` flips false, so
  // reset the expansion that would otherwise outlive the banner.
  useEffect((): void => {
    if (!show) {
      setExpanded(false);
    }
  }, [show]);

  // The card folds back with its minimize button, a press outside it, or
  // Escape (which also returns focus to the banner).
  useEffect(() => {
    if (!expanded) {
      return;
    }
    const container = containerRef.current;
    // The banner's button turns inert while the card is open, so focus moves
    // into the card instead of dropping to the page.
    (
      container?.querySelector<HTMLElement>(
        '[data-testid="mobile-app-prompt-qr"] button',
      ) ??
      container?.querySelector<HTMLElement>(
        '[data-testid="mobile-app-prompt-minimize"]',
      )
    )?.focus({ preventScroll: true });
    // Fold on the outside click, not on pointerdown: folding shrinks the
    // bottom-anchored footer and moves the banners above it, so a fold between
    // press and release would make that press miss the button it started on.
    const onOutsideClick = (event: MouseEvent): void => {
      if (
        event.target instanceof Node &&
        container?.contains(event.target) !== true
      ) {
        setExpanded(false);
      }
    };
    // Only an Escape from inside the card folds it: one pressed in the command
    // palette or another overlay belongs to that overlay.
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
              // Always two lines, split where the phrase breaks naturally.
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
